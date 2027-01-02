import { joinSorted } from "../../common/streams.js";
import { applyIndexOwned } from "../../store/checkout/checkout.js";
import { checkoutStoreMutations } from "../../store/core/checkout-mutations-registry.js";
import { checkoutTreeExcluding, indexFromTree } from "../checkout/checkout.js";
import { nestedScope } from "../checkout/nested-scope.js";
import { trySparseHardReset } from "../checkout/sparse-restore.js";
import type { GitContext } from "../core/context.js";
import { requireSharedMutationScope } from "../core/mutation-scope.js";
import { operationRefLogMetadata } from "../core/ref-log.js";
import type { Repository } from "../repository/repository.js";
import { repositoryMutations } from "../repository/repository.js";
import { type Pathspec, uniquePathspecs } from "../worktree/pathspec-prefix.js";
import type { Worktree } from "../worktree/worktree.js";
import { compilePathspecs, hasGlobSyntax } from "../worktree/worktree-io.js";

export interface ResetOptions {
  /** Unstage these paths back to `ref`, leaving the working tree alone. */
  paths?: Pathspec[];
  /** Move the current branch to `ref` and rewrite index and working tree. */
  hard?: boolean;
  /** Commit-ish to reset to. Defaults to HEAD. */
  ref?: string;
  excludeRoots?: readonly string[];
}

export function reset(
  context: GitContext,
  repo: Repository,
  worktree: Worktree,
  options: ResetOptions = {},
): void {
  if (options.hard === true) {
    requireSharedMutationScope(repo.store.db, worktree);
    hardReset(context, repo, worktree, options);
    return;
  }

  const specs = normalizeSpecs(options.paths ?? []);
  const pathspec = compilePathspecs(specs);
  const tree = targetTree(repo, options.ref);
  if (specs.length === 0) {
    // This one genuinely replaces the whole index, so the big hammer fits.
    checkoutStoreMutations(repo.checkout).indexReplaceOwned(indexFromTree(repo, tree));
    return;
  }

  // Tree and index are both path-ordered, so one merge decides each path.
  applyIndexOwned(repo.checkout, (sink) => {
    let restored: string | null = null;
    for (const row of joinSorted(indexFromTree(repo, tree), repo.checkout.indexScan(), {
      left: (entry) => entry.path,
      right: (entry) => entry.path,
    })) {
      if (!pathspec.matches(row.path)) continue;
      // A conflicted path repeats across stages, and only its first row carries the tree
      // entry. Clearing it once is enough, and indexPut only ever overwrites stage 0.
      if (row.path === restored) continue;
      if (row.right !== undefined && row.right.stage !== 0) sink.remove(row.path);
      if (row.left === undefined) {
        if (row.right !== undefined) sink.remove(row.path);
        continue;
      }
      if (row.right?.stage === 0) sink.put(row.left);
      else sink.putReplacing(row.left);
      restored = row.path;
    }
  });
}

function hardReset(
  context: GitContext,
  repo: Repository,
  worktree: Worktree,
  options: ResetOptions,
): void {
  repo.store.db.transactionSync(() => {
    const commit = targetCommit(repo, options.ref);
    const tree = commit === null ? null : repo.readCommit(commit).tree;
    const head = repo.head();
    if (commit !== null) {
      const metadata = operationRefLogMetadata(context, repo, "reset: hard");
      const mutation =
        head.ref === null ? { head: commit } : { puts: [{ name: head.ref, target: commit }] };
      repositoryMutations(repo).mutateRefsOwned(mutation, metadata);
    }
    const nestedRoots = options.excludeRoots ?? [];
    if (
      tree !== null &&
      nestedRoots.length === 0 &&
      trySparseHardReset(context, repo, worktree, tree)
    ) {
      return;
    }
    const { foreign, shared } = nestedScope(repo, worktree, tree, nestedRoots);
    checkoutTreeExcluding(repo, worktree, tree, foreign, {
      discardUnmerged: true,
      restoreStructure: true,
      keepDirectories: shared,
    });
  });
}

function targetCommit(repo: Repository, ref?: string): string | null {
  if (ref === undefined || ref === "HEAD") {
    const { oid } = repo.head();
    return oid === null ? null : repo.peel(oid);
  }
  return repo.peel(repo.revParse(ref));
}

function targetTree(repo: Repository, ref?: string): string | null {
  const commit = targetCommit(repo, ref);
  return commit === null ? null : repo.readCommit(commit).tree;
}

function normalizeSpecs(paths: readonly Pathspec[]): Pathspec[] {
  return uniquePathspecs(
    paths.map((raw) => {
      if (typeof raw !== "string") return raw;
      let spec = raw;
      while (spec.startsWith("./")) spec = spec.slice(2);
      if (!hasGlobSyntax(spec)) spec = spec.replace(/\/+$/, "");
      return spec === "." ? "" : spec;
    }),
  );
}
