import { GitError, hasErrorCode } from "../../common/errors.js";
import { isTreeMode } from "../../common/objects.js";
import { stageZero } from "../../ops/checkout/checkout.js";
import { type GitContext, openRepository } from "../../ops/core/context.js";
import { requireSharedMutationScope } from "../../ops/core/mutation-scope.js";
import { operationRefLogMetadata } from "../../ops/core/ref-log.js";
import { withPromisorHydratedMutation } from "../../ops/network/network.js";
import { checkoutCommit } from "../../ops/refs/refs.js";
import type { Repository } from "../../ops/repository/repository.js";
import { repositoryMutations } from "../../ops/repository/repository.js";
import { treeStream } from "../../ops/tree/tree-stream.js";
import {
  type Pathspec,
  pathspecPath,
  requirePathspecsMatched,
  resolveDirectoryPathspec,
  resolvePathspec,
  withoutClosingSlash,
} from "../../ops/worktree/worktree-io.js";
import { promisorFetchFailure } from "../network/network-output.js";
import { boundedPublishedGitCliResult, gitCliResult } from "../result.js";
import type { GitCliResult, ResolvedGitCliRunOptions } from "../types.js";

export interface ResolvedAddPath {
  input: string;
  path: Pathspec;
}

/**
 * One guarded CLI mutation. A promised blob it reads is hydrated from the
 * promisor remote and the whole attempt retried, as the client API does.
 */
export async function runMutation<Outcome>(
  context: GitContext,
  repo: Repository,
  options: ResolvedGitCliRunOptions,
  operation: () => Outcome,
  formatSuccess: (outcome: Outcome) => GitCliResult,
  mapOperationFailure: (error: unknown) => GitCliResult | undefined,
): Promise<GitCliResult> {
  let result: GitCliResult;
  // Map native refusals only after the guard transaction has rolled every staged write back.
  try {
    result = await withPromisorHydratedMutation(context, repo, () => formatSuccess(operation()));
  } catch (error) {
    repo.store.revalidateStorageCaches();
    const mapped = mapOperationFailure(error) ?? promisorFetchFailure(error, { options });
    if (mapped === undefined) throw error;
    result = mapped;
  }
  return boundedPublishedGitCliResult(result, options);
}

export async function withRepository(
  context: GitContext,
  cwd: string,
  options: ResolvedGitCliRunOptions,
  body: (repo: Repository) => GitCliResult | Promise<GitCliResult>,
): Promise<GitCliResult> {
  let repo: Repository;
  try {
    repo = openRepository(context, cwd);
  } catch (error) {
    if (!hasErrorCode(error, "ENOTAREPO")) throw error;
    return boundedPublishedGitCliResult(
      gitCliResult(
        "",
        "fatal: not a git repository (or any of the parent directories): .git\n",
        128,
      ),
      options,
    );
  }
  return body(repo);
}

export function requireTransactionalWorktree(context: GitContext, repo: Repository): void {
  requireSharedMutationScope(repo.store.db, context.worktree);
}

export function resolveMutationPaths(
  repo: Repository,
  cwd: string,
  inputs: readonly string[],
  resolve: typeof resolvePathspec = resolvePathspec,
): ResolvedAddPath[] {
  const paths: ResolvedAddPath[] = [];
  for (const input of inputs) {
    const path = resolve(repo.root, cwd, input);
    if (path === null) {
      throw new GitError(
        "EPATHOUTSIDE",
        `${input}: '${input}' is outside repository at '${repo.root}'`,
      );
    }
    paths.push({ input, path });
  }
  return paths;
}

/** As `resolveMutationPaths`, for a command that writes files: see `withoutFiles`. */
export function resolveRestorePaths(
  repo: Repository,
  cwd: string,
  inputs: readonly string[],
): ResolvedAddPath[] {
  return resolveMutationPaths(repo, cwd, inputs, resolveDirectoryPathspec);
}

export type PathSource = (path: string) => string | null;

export function treeSource(repo: Repository, ref: string): PathSource {
  const tree = repo.readCommit(checkoutCommit(repo, ref)).tree;
  return (path) => repo.resolveTreePath(tree, path)?.mode ?? null;
}

export function indexSource(repo: Repository): PathSource {
  return (path) => repo.checkout.indexGet(path)?.mode.toString(8) ?? null;
}

/**
 * In Git `a/` names a directory or a submodule. Where a source holds a file `a`, the slash
 * stays, so that the file is not written over a directory in its place.
 */
export function withoutFiles(
  paths: readonly ResolvedAddPath[],
  sources: readonly PathSource[],
): ResolvedAddPath[] {
  return paths.map((path) => {
    const spec = withoutClosingSlash(path.path);
    if (spec === path.path) return path;
    const isFile = sources.some((source) => {
      const mode = source(pathspecPath(spec));
      return mode !== null && mode !== "160000" && !isTreeMode(mode);
    });
    return isFile ? path : { input: path.input, path: spec };
  });
}

export function requireTreePaths(
  repo: Repository,
  ref: string,
  paths: readonly ResolvedAddPath[],
): string {
  const tree = repo.readCommit(checkoutCommit(repo, ref)).tree;
  requirePathspecsMatched(
    paths.map((path) => path.path),
    [treeStream(repo, tree), repo.checkout.indexScan()],
  );
  return tree;
}

export function requireIndexPaths(repo: Repository, paths: readonly ResolvedAddPath[]): void {
  requirePathspecsMatched(
    paths.map((path) => path.path),
    [stageZero(repo.checkout.indexScan())],
  );
}

export function moveResetHead(context: GitContext, repo: Repository, ref: string): void {
  const commit = repo.peel(repo.revParse(ref));
  const head = repo.head();
  repositoryMutations(repo).mutateRefsOwned(
    head.ref === null ? { head: commit } : { puts: [{ name: head.ref, target: commit }] },
    operationRefLogMetadata(context, repo, "reset: hard"),
  );
}
