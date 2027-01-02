import { hasErrorCode } from "../../common/errors.js";
import { comparePaths, gitParentPath } from "../../common/paths.js";
import type { SparseWorkspaceRow, SparseWorkspaceSource } from "../../store/core/contracts.js";
import type { IndexEntry } from "../../store/index.js";
import type { Repository } from "../repository/repository.js";
import { isRepositoryMark } from "../worktree/git-entries.js";
import { hydrateSparseCandidates, sparseCandidatePaths } from "../worktree/sparse-candidates.js";
import type { WorktreePath } from "../worktree/worktree-io.js";
import type { AddSources } from "./staging-add.js";
import { addIndexSource } from "./staging-add-stage.js";

const GITLINK = 0o160000;

export interface TrackedAddSources {
  index: IndexEntry[];
  worktree: WorktreePath[];
}

/**
 * Whole-tree add inputs restricted to the complete tracker's candidates, the
 * set sparse status hydrates. Null means the tracker cannot answer and the
 * caller takes the full scan.
 */
export function trackedAddSources(
  repo: Repository,
  source: SparseWorkspaceSource | undefined,
): TrackedAddSources | null {
  if (source === undefined) return null;
  try {
    const state = source.readState(repo.checkout.checkoutId);
    if (!state.available) return null;
    const currentTreeOid = repo.headTree();
    const paths = sparseCandidatePaths(
      repo,
      source.dirtyPaths(repo.checkout.checkoutId),
      state.baselineTreeOid,
      currentTreeOid,
    );
    if (paths === null) return null;
    if (paths.length === 0) return { index: [], worktree: [] };
    const rows = hydrateSparseCandidates(
      repo,
      source,
      state.baselineTreeOid,
      currentTreeOid,
      paths,
    );
    return rows === null ? null : trackedRows(rows);
  } catch (error) {
    if (hasErrorCode(error, "E2BIG")) return null;
    throw error;
  }
}

function trackedRows(rows: readonly SparseWorkspaceRow[]): TrackedAddSources {
  const sources: TrackedAddSources = { index: [], worktree: [] };
  for (const row of rows) {
    sources.index.push(...row.index);
    if (row.worktree !== null && row.worktree.type !== "dir") {
      sources.worktree.push({ path: row.path, stat: row.worktree });
    }
  }
  return sources;
}

/**
 * The same candidates against `tree` in place of the checkout's index, for a scratch
 * index loaded from it. Null also where a gitlink changed or a new file lies below one,
 * which only the stored rows can tell apart, and where another repository has to be refused.
 */
export function treeAddSources(
  repo: Repository,
  source: SparseWorkspaceSource | undefined,
  tree: string,
): AddSources | null {
  if (source === undefined) return null;
  try {
    const { checkoutId } = repo.checkout;
    const state = source.readState(checkoutId);
    if (!state.available) return null;
    const baseline = state.baselineTreeOid;
    const paths = sparseCandidatePaths(repo, source.dirtyPaths(checkoutId), baseline, tree);
    if (paths === null) return null;
    const rows = hydrateSparseCandidates(repo, source, baseline, tree, paths);
    if (rows === null) return null;
    const entries: IndexEntry[] = [];
    for (const { path, current, index } of rows) {
      if (current?.mode === "160000" || index.some((entry) => entry.mode === GITLINK)) return null;
      if (current === null) continue;
      const mode = Number.parseInt(current.mode, 8);
      entries.push({ path, stage: 0, mode, oid: current.oid, size: null, mtime: null, ino: null });
    }
    const above = new Set<string>();
    for (const row of rows) {
      if (row.current !== null) continue;
      for (let parent = gitParentPath(row.path); parent !== ""; parent = gitParentPath(parent)) {
        if (above.has(parent)) break;
        above.add(parent);
      }
    }
    if (above.size > 0) {
      const sorted = [...above].sort(comparePaths);
      const parents = hydrateSparseCandidates(repo, source, baseline, tree, sorted);
      if (parents === null || parents.some((row) => row.current?.mode === "160000")) return null;
    }
    const { worktree } = trackedRows(rows);
    if (worktree.some((row) => isRepositoryMark(row.path))) return null;
    return { index: addIndexSource(entries, undefined), worktree };
  } catch (error) {
    if (hasErrorCode(error, "E2BIG")) return null;
    throw error;
  }
}
