// Bounded clean-workspace checkout without traversing the full tree.

import { CorruptError, hasErrorCode } from "../../common/errors.js";
import type { SelectedPathResult, SparseWorkspaceResult } from "../../store/core/contracts.js";
import type { SparseTrackerSeedEntry } from "../../store/sparse/capability.js";
import type { GitContext } from "../core/context.js";
import type { Repository } from "../repository/repository.js";
import type { TargetEntry } from "../tree/tree-stream.js";
import type { Worktree } from "../worktree/worktree.js";
import { checkoutSparseChanges, type SparseCheckoutChange } from "./sparse-checkout-apply.js";
import { selectedSparseWorkspaceRows } from "./sparse-checkout-selected.js";
import { sparseCheckoutWorktreeMatches } from "./sparse-checkout-worktree.js";
import { hasNestedPaths, settleSparseTracker } from "./sparse-settle.js";

const SPARSE_CHECKOUT_PATHS = 1_000;

export interface SparseCheckoutCandidate {
  path: string;
  before: TargetEntry | undefined;
  after: TargetEntry | undefined;
}

type AvailableSparseWorkspaceResult = Extract<SparseWorkspaceResult, { available: true }>;

/**
 * A settled tracker marks every path that differs from HEAD, untracked and ignored
 * files included: every seal records the files it saw, and every later write is
 * journaled. Empty directories are replaceable, and hydrate reads each diff
 * path's real type, so only the tree diff can block. A seal over unrecorded
 * content is undefined behavior.
 *
 * Returns the marks that stay, or null when the full checkout must decide. With
 * `carry`, local changes stay when the tree diff does not reach them, as Git's
 * two-way merge keeps them; without it any mark declines.
 */
export function trySparseCheckout(
  context: GitContext,
  repo: Repository,
  worktree: Worktree,
  targetTreeOid: string,
  carry: boolean,
): SparseTrackerSeedEntry[] | null {
  const source = context.sparseWorkspace;
  if (source === undefined) return null;

  let applying = false;
  try {
    const baselineTreeOid = repo.headTree();
    const marks = settleSparseTracker(context, repo, worktree);
    if (marks === null || (!carry && marks.length > 0)) return null;
    if (repo.checkout.hasCheckoutBlockingIndexEntries()) return null;

    const candidates = sparseCheckoutCandidates(repo, baselineTreeOid, targetTreeOid);
    if (candidates === null) return null;
    if (candidates.length === 0) return marks;
    if (marksMeetCandidates(marks, candidates)) return null;

    const hydrated =
      selectSparseCheckoutRows(context, repo, candidates) ??
      hydrateSparseCheckoutRows(source, repo, candidates, baselineTreeOid, targetTreeOid);
    if (hydrated === null) return null;
    if (hydrated.rows.length !== candidates.length) {
      throw new CorruptError("sparse checkout hydration returned the wrong row count");
    }
    const changes: SparseCheckoutChange[] = [];
    for (let index = 0; index < candidates.length; index++) {
      const candidate = candidates[index];
      const row = hydrated.rows[index];
      if (candidate === undefined || row === undefined || row.path !== candidate.path) {
        throw new CorruptError("sparse checkout hydration returned unordered rows");
      }
      changes.push({
        path: candidate.path,
        before: candidate.before,
        after: candidate.after,
        worktreeType: row.worktree?.type ?? null,
      });
    }
    if (!sparseCheckoutWorktreeMatches(repo, worktree, hydrated.rows)) return null;
    applying = true;
    return checkoutSparseChanges(repo, worktree, changes) ? marks : null;
  } catch (error) {
    if (!applying && hasErrorCode(error, "E2BIG")) return null;
    throw error;
  }
}

/** Whether a marked path is a diff path, or contains or lies below one. */
function marksMeetCandidates(
  marks: readonly SparseTrackerSeedEntry[],
  candidates: readonly SparseCheckoutCandidate[],
): boolean {
  if (marks.length === 0) return false;
  const marked = new Set(marks.map(({ path }) => path));
  if (candidates.some(({ path }) => marked.has(path))) return true;
  return hasNestedPaths([...marked, ...candidates.map(({ path }) => path)]);
}

function hydrateSparseCheckoutRows(
  source: NonNullable<GitContext["sparseWorkspace"]>,
  repo: Repository,
  candidates: readonly SparseCheckoutCandidate[],
  baselineTreeOid: string | null,
  targetTreeOid: string,
): AvailableSparseWorkspaceResult | null {
  const hydrated = source.hydrate({
    repoId: repo.store.repoId,
    checkoutId: repo.checkout.checkoutId,
    root: repo.root,
    baselineTreeOid,
    currentTreeOid: targetTreeOid,
    paths: candidates.map((candidate) => candidate.path),
  });
  return hydrated.available ? hydrated : null;
}

function selectSparseCheckoutRows(
  context: GitContext,
  repo: Repository,
  candidates: readonly SparseCheckoutCandidate[],
): AvailableSparseWorkspaceResult | null {
  const source = context.selectedPaths;
  if (source === undefined || hasStructuralCandidates(candidates)) return null;
  const selected: SelectedPathResult = source.select({
    repoId: repo.store.repoId,
    checkoutId: repo.checkout.checkoutId,
    root: repo.root,
    specs: candidates.map((candidate) => ({ path: candidate.path, recursive: false })),
  });
  if (!selected.available) return null;
  return selectedSparseWorkspaceRows(candidates, selected);
}

function hasStructuralCandidates(candidates: readonly SparseCheckoutCandidate[]): boolean {
  for (let left = 0; left < candidates.length; left++) {
    const parent = candidates[left];
    if (parent === undefined) continue;
    for (let right = left + 1; right < candidates.length; right++) {
      const child = candidates[right];
      if (
        child !== undefined &&
        child.path.length > parent.path.length &&
        child.path.startsWith(parent.path) &&
        child.path.charCodeAt(parent.path.length) === 0x2f
      ) {
        return true;
      }
    }
  }
  return false;
}

function sparseCheckoutCandidates(
  repo: Repository,
  baselineTreeOid: string | null,
  targetTreeOid: string,
): SparseCheckoutCandidate[] | null {
  const candidates: SparseCheckoutCandidate[] = [];
  for (const entry of repo.store.walkTreeDiff(baselineTreeOid, targetTreeOid)) {
    if (entry.beforeMode === "160000" || entry.afterMode === "160000") {
      return null;
    }
    if (candidates.length === SPARSE_CHECKOUT_PATHS) {
      return null;
    }
    candidates.push({
      path: entry.path,
      before:
        entry.beforeMode === null || entry.beforeOid === null
          ? undefined
          : { path: entry.path, mode: entry.beforeMode, oid: entry.beforeOid },
      after:
        entry.afterMode === null || entry.afterOid === null
          ? undefined
          : { path: entry.path, mode: entry.afterMode, oid: entry.afterOid },
    });
  }
  return candidates;
}
