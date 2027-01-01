// What the index tracker still cannot vouch for, once clean files lost their marks.

import type { SparseTrackerSeedEntry } from "../../store/sparse/capability.js";
import { type GitContext, nestedRoots } from "../core/context.js";
import type { Repository } from "../repository/repository.js";
import { sparseStatus } from "../status/status-sparse.js";
import type { Worktree } from "../worktree/worktree.js";

/**
 * Every write marks its path, the engine's own writes too, so a marked file is often
 * clean. Returns the marks that remain relative to HEAD's tree, which is the tracker's
 * baseline afterwards; null when only a full walk can answer.
 */
export function settleSparseTracker(
  context: GitContext,
  repo: Repository,
  worktree: Worktree,
): SparseTrackerSeedEntry[] | null {
  const source = context.sparseWorkspace;
  if (source === undefined || context.indexTracker === undefined) return null;
  // Writes below a nested checkout are journaled to it, so no mark here names its files.
  if (nestedRoots(context, repo.root).length > 0) return null;
  const checkoutId = repo.checkout.checkoutId;
  const state = source.readState(checkoutId);
  if (!state.available) return null;
  const options = { untrackedFiles: "no", renames: false } as const;
  if (sparseStatus(repo, worktree, options, context, state.baselineTreeOid) === null) return null;
  // A reseal past its bound invalidates the tracker and leaves the old marks behind.
  const settled = source.readState(checkoutId);
  if (!settled.available || settled.baselineTreeOid !== repo.headTree()) return null;
  return [...source.dirtyPaths(checkoutId)].map(({ path, flags }) => ({ path, flags }));
}

/** Whether one of `paths` lies below another. */
export function hasNestedPaths(paths: Iterable<string>): boolean {
  const known = new Set(paths);
  for (const path of known) {
    for (let at = path.indexOf("/"); at !== -1; at = path.indexOf("/", at + 1)) {
      if (known.has(path.slice(0, at))) return true;
    }
  }
  return false;
}
