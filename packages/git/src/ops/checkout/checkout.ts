// Materialising a tree into the working tree, and keeping the SQL index in step with it.

import type { IndexStore } from "../../store/index.js";
import type { Repository } from "../repository/repository.js";
import { treeStream } from "../tree/tree-stream.js";
import type { Pathspec } from "../worktree/pathspec-prefix.js";
import type { Worktree } from "../worktree/worktree.js";
import { checkoutTreeInternal } from "./checkout-operation.js";
import { checkoutInternalOptions, readOnlyIndex, targetFromIndex } from "./checkout-support.js";
import type { CheckoutOptions } from "./checkout-types.js";
import { nestedScope } from "./nested-scope.js";

export type { TargetEntry } from "../tree/tree-stream.js";
export { type CompiledPathspecMatcher, compilePathspecs } from "../worktree/worktree-io.js";
export { sameTreeEntry } from "./checkout-carry.js";
export {
  indexFromTree,
  isTree,
  matchesPaths,
  stageZero,
  treeEntries,
  writeEntry,
} from "./checkout-support.js";
export type { CheckoutOptions } from "./checkout-types.js";

/**
 * Bring the working tree and the index to `treeOid`. Entries already
 * matching are left alone, so a checkout that changes one file touches one
 * file.
 */
export function checkoutTree(
  repo: Repository,
  worktree: Worktree,
  treeOid: string | null,
  options: CheckoutOptions = {},
  index: IndexStore = repo.checkout,
): void {
  checkoutTreeInternal(
    repo,
    worktree,
    () => treeStream(repo, treeOid),
    checkoutInternalOptions(repo, options, []),
    index,
  );
}

/** Materialize while preserving registered checkout roots owned by another repository view. */
export function checkoutTreeExcluding(
  repo: Repository,
  worktree: Worktree,
  treeOid: string | null,
  excludeRoots: readonly string[],
  options: CheckoutOptions = {},
  index: IndexStore = repo.checkout,
): void {
  checkoutTreeInternal(
    repo,
    worktree,
    () => treeStream(repo, treeOid),
    checkoutInternalOptions(repo, options, excludeRoots),
    index,
  );
}

/** Restore selected worktree paths from a tree without changing index rows. */
export function checkoutWorktreePathsExcluding(
  repo: Repository,
  worktree: Worktree,
  treeOid: string | null,
  paths: Pathspec[],
  nestedRoots: readonly string[],
): void {
  const { foreign, shared } = nestedScope(repo, worktree, treeOid, nestedRoots);
  checkoutTreeExcluding(
    repo,
    worktree,
    treeOid,
    foreign,
    { paths, prune: true, restoreStructure: true, keepDirectories: shared },
    readOnlyIndex(repo),
  );
}

/** Restore selected worktree paths from stage 0 without changing any index row. */
export function checkoutIndexPathsExcluding(
  repo: Repository,
  worktree: Worktree,
  paths: Pathspec[],
  nestedRoots: readonly string[],
): void {
  const { foreign } = nestedScope(repo, worktree, "index", nestedRoots);
  checkoutTreeInternal(
    repo,
    worktree,
    () => targetFromIndex(repo.checkout.indexScan()),
    checkoutInternalOptions(repo, { paths, prune: true, restoreStructure: true }, foreign),
    readOnlyIndex(repo),
  );
}
