import { GitError } from "../../common/errors.js";
import { joinPath } from "../../common/paths.js";
import { joinSorted, joinSorted3 } from "../../common/streams.js";
import { applyIndexOwned } from "../../store/checkout/checkout.js";
import type { IndexStore } from "../../store/index.js";
import { requireSharedMutationScope } from "../core/mutation-scope.js";
import type { Repository } from "../repository/repository.js";
import { type TargetEntry, treeStream } from "../tree/tree-stream.js";
import type { Worktree } from "../worktree/worktree.js";
import {
  type CompiledPathspecMatcher,
  compilePathspecs,
  walkWorktreeEntriesStream,
} from "../worktree/worktree-io.js";
import { carriedTarget } from "./checkout-carry.js";
import {
  type CheckoutPrunePlan,
  CheckoutRemovalStream,
  pruneEmptyDirectories,
} from "./checkout-removals.js";
import {
  discardUnmergedPaths,
  ReplacedIndexPaths,
  restoreStructuralConflicts,
  WorktreeRemovalBatcher,
} from "./checkout-structure.js";
import {
  bareIndexEntry,
  boundedCheckoutSourceRows,
  boundedCheckoutWorktreeEntries,
  CHECKOUT_WINDOW_ROWS,
  type CheckoutCandidate,
  checkoutWriteBudget,
  flushCheckoutCandidates,
  intersectsExcluded,
  stageZero,
} from "./checkout-support.js";
import type { CheckoutInternalOptions } from "./checkout-types.js";
import { flushCheckoutWrites } from "./checkout-writes.js";
import { isStandingRoot } from "./nested-scope.js";

const GITLINK = 0o160000;

/** Refuse what the checkout would have to change inside a nested repository or in its place. */
function requireExcludedUntouched(
  repo: Repository,
  worktree: Worktree,
  target: () => Iterable<TargetEntry>,
  options: CheckoutInternalOptions,
  pathspec: CompiledPathspecMatcher,
  index: IndexStore,
): void {
  const roots = options.relativeExcludeRoots;
  if (roots.length === 0) return;
  for (const row of joinSorted(
    boundedCheckoutSourceRows(target(), options.maxSourceRowsPerPass, "tree"),
    boundedCheckoutSourceRows(index.indexScan(), options.maxSourceRowsPerPass, "index"),
    {
      left: (entry) => entry.path,
      right: (entry) => entry.path,
    },
  )) {
    const { path, left, right } = row;
    if (!intersectsExcluded(path, roots) || !pathspec.matches(path)) continue;
    if (left === undefined && options.prune === false) continue;
    const sameIndex =
      left !== undefined &&
      right?.stage === 0 &&
      right.oid === left.oid &&
      right.mode === Number.parseInt(left.mode, 8);
    if (sameIndex) {
      if (options.preserveMatchingIndex === true || right.mode === GITLINK) continue;
      const replaced = roots.some(
        (root) =>
          (root === path || root.startsWith(`${path}/`)) &&
          isStandingRoot(repo, worktree, joinPath(repo.root, root)),
      );
      if (!replaced) continue;
    }
    throw new GitError("ECHECKOUTFAIL", `checkout target changes foreign checkout path ${path}`);
  }
}

export function checkoutTreeInternal(
  repo: Repository,
  worktree: Worktree,
  tree: () => Iterable<TargetEntry>,
  options: CheckoutInternalOptions,
  index: IndexStore,
): void {
  const carry = options.carry;
  const target =
    carry === undefined
      ? tree
      : () =>
          carriedTarget(
            tree(),
            treeStream(repo, carry.baselineTree),
            index.indexScan(),
            carry.replaced,
          );
  const pathspec = compilePathspecs(options.paths);
  // A carried entry is the index entry itself, so preserving matches keeps it.
  const preserveMatchingIndex = options.preserveMatchingIndex === true || carry !== undefined;
  options = { ...options, pathspec, preserveMatchingIndex };
  requireSharedMutationScope(repo.store.db, worktree);
  requireExcludedUntouched(repo, worktree, target, options, pathspec, index);
  const writeBudget = checkoutWriteBudget(options.maxWriteBytes);
  if (options.discardUnmerged === true) {
    discardUnmergedPaths(
      repo,
      worktree,
      options.maxWorktreeRowsPerPass,
      options.maxSourceRowsPerPass,
      index,
      options.excludeRoots,
    );
  }
  const replaced =
    options.restoreStructure === true
      ? restoreStructuralConflicts(repo, worktree, target, options, index)
      : new ReplacedIndexPaths();
  let prunePlan: CheckoutPrunePlan | undefined;

  // Remove obsolete paths before writing replacements. This also handles a
  // directory-to-file transition without retaining the whole target tree.
  applyIndexOwned(index, (sink) => {
    const removals = new CheckoutRemovalStream(repo, worktree, sink, {
      replaced,
      maxWorktreeRows: options.maxWorktreeRowsPerPass,
      excludeRoots: options.excludeRoots,
      relativeExcludeRoots: options.relativeExcludeRoots,
      keepDirectories: options.keepDirectories ?? [],
    });
    for (const row of joinSorted(
      boundedCheckoutSourceRows(target(), options.maxSourceRowsPerPass, "tree"),
      stageZero(
        boundedCheckoutSourceRows(index.indexScan(), options.maxSourceRowsPerPass, "index"),
      ),
      {
        left: (entry) => entry.path,
        right: (entry) => entry.path,
      },
    )) {
      const entry = row.left;
      const existing = row.right;
      if (intersectsExcluded(row.path, options.relativeExcludeRoots)) continue;
      if (entry !== undefined || existing === undefined || options.prune === false) continue;
      if (!pathspec.matches(existing.path)) continue;
      removals.remove(existing.path, existing.mode === GITLINK);
    }
    prunePlan = removals.finish();
  });
  if (prunePlan !== undefined) pruneEmptyDirectories(worktree, prunePlan);

  const written: TargetEntry[] = [];
  const candidates: CheckoutCandidate[] = [];
  const gitlinkFiles = new WorktreeRemovalBatcher(repo.root);
  const removeFiles = (paths: string[] | undefined): void => {
    if (paths !== undefined) worktree.removeFiles(paths);
  };
  applyIndexOwned(index, (sink) => {
    for (const row of joinSorted3(
      boundedCheckoutSourceRows(target(), options.maxSourceRowsPerPass, "tree"),
      stageZero(
        boundedCheckoutSourceRows(index.indexScan(), options.maxSourceRowsPerPass, "index"),
      ),
      boundedCheckoutWorktreeEntries(
        walkWorktreeEntriesStream(worktree, repo.root, {
          excludeRoots: options.excludeRoots,
          includeIgnored: true,
          maxScanRows: options.maxWorktreeRowsPerPass,
        }),
        options.maxWorktreeRowsPerPass,
      ),
      { a: (entry) => entry.path, b: (entry) => entry.path, c: (entry) => entry.path },
    )) {
      const entry = row.a;
      if (entry === undefined || !pathspec.matches(entry.path)) continue;
      if (intersectsExcluded(entry.path, options.relativeExcludeRoots)) continue;
      const sameIndex =
        row.b !== undefined &&
        row.b.oid === entry.oid &&
        row.b.mode === Number.parseInt(entry.mode, 8);
      if (options.preserveMatchingIndex === true && sameIndex) continue;
      if (entry.mode === "160000") {
        // The index names the submodule's commit; its content is never checked out.
        if (row.c !== undefined) removeFiles(gitlinkFiles.push(entry.path));
        if (!sameIndex) sink.putReplacing(bareIndexEntry(entry));
        continue;
      }
      candidates.push({ entry, index: row.b, worktree: row.c });
      if (candidates.length >= CHECKOUT_WINDOW_ROWS) {
        flushCheckoutCandidates(repo, worktree, candidates, written, sink, writeBudget);
      }
    }
    flushCheckoutCandidates(repo, worktree, candidates, written, sink, writeBudget);
    flushCheckoutWrites(repo, worktree, written, sink, writeBudget);
  });
  removeFiles(gitlinkFiles.take());
}
