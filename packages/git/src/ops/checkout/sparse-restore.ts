// Hard reset and path restore that touch only the paths the index tracker names.

import { hasErrorCode } from "../../common/errors.js";
import { applyIndexOwned } from "../../store/checkout/checkout.js";
import type { SparseWorkspaceRow } from "../../store/core/contracts.js";
import type { GitContext } from "../core/context.js";
import type { Repository } from "../repository/repository.js";
import type { TargetEntry } from "../tree/tree-stream.js";
import type { Pathspec } from "../worktree/pathspec-prefix.js";
import { hydrateSparseCandidates, sparseCandidatePaths } from "../worktree/sparse-candidates.js";
import type { Worktree } from "../worktree/worktree.js";
import { type CompiledPathspecMatcher, compilePathspecs } from "../worktree/worktree-io.js";
import { type CheckoutCandidate, flushCheckoutCandidates } from "./checkout-support.js";
import { flushCheckoutWrites } from "./checkout-writes.js";
import { checkoutSparseChanges, type SparseCheckoutChange } from "./sparse-checkout-apply.js";
import { hasNestedPaths, settleSparseTracker } from "./sparse-settle.js";

const GITLINK = 0o160000;

interface RestorePlan {
  writes: CheckoutCandidate[];
  /** Tracked paths the target does not have. */
  removals: SparseCheckoutChange[];
  untracked: string[];
}

/** Null when a row needs the structural or conflict handling of the full checkout. */
function planRestore(rows: readonly SparseWorkspaceRow[]): RestorePlan | null {
  const plan: RestorePlan = { writes: [], removals: [], untracked: [] };
  for (const row of rows) {
    const index = row.index[0];
    if (row.index.some((entry) => entry.stage !== 0 || entry.mode === GITLINK)) return null;
    if (row.current?.mode === "160000" || row.worktree?.type === "dir") return null;
    if (row.current !== null) {
      plan.writes.push({
        entry: { path: row.path, mode: row.current.mode, oid: row.current.oid },
        index,
        worktree: row.worktree === null ? undefined : { path: row.path, stat: row.worktree },
      });
    } else if (index !== undefined) {
      plan.removals.push({
        path: row.path,
        before: { path: row.path, mode: index.mode.toString(8), oid: index.oid },
        after: undefined,
        worktreeType: row.worktree?.type ?? null,
      });
    } else if (row.worktree !== null) {
      plan.untracked.push(row.path);
    }
  }
  return plan;
}

function applyWrites(
  repo: Repository,
  worktree: Worktree,
  writes: readonly CheckoutCandidate[],
): void {
  applyIndexOwned(repo.checkout, (sink) => {
    const written: TargetEntry[] = [];
    flushCheckoutCandidates(repo, worktree, [...writes], written, sink, undefined);
    flushCheckoutWrites(repo, worktree, written, sink);
  });
}

/** Bring index and worktree to HEAD's tree, which the caller has already moved. */
export function trySparseHardReset(
  context: GitContext,
  repo: Repository,
  worktree: Worktree,
  tree: string,
): boolean {
  const marks = settleSparseTracker(context, repo, worktree);
  const source = context.sparseWorkspace;
  if (marks === null || source === undefined) return false;
  if (marks.length === 0) return true;
  const paths = marks.map(({ path }) => path);
  if (hasNestedPaths(paths)) return false;
  const rows = hydrateSparseCandidates(repo, source, tree, tree, paths);
  const plan = rows === null ? null : planRestore(rows);
  if (plan === null) return false;
  if (plan.removals.length > 0 && !checkoutSparseChanges(repo, worktree, plan.removals)) {
    return false;
  }
  applyWrites(repo, worktree, plan.writes);
  const untracked = new Set(plan.untracked);
  context.indexTracker?.reseal(
    repo.checkout.checkoutId,
    tree,
    marks.filter(({ path }) => untracked.has(path)),
  );
  return true;
}

/**
 * Restore the selected paths from `tree`. An untracked file in the way and every
 * file/directory change are left to the full checkout, which refuses or repairs them.
 */
export function trySparsePathRestore(
  context: GitContext,
  repo: Repository,
  worktree: Worktree,
  tree: string,
  specs: readonly Pathspec[],
): boolean {
  const marks = settleSparseTracker(context, repo, worktree);
  const source = context.sparseWorkspace;
  if (marks === null || source === undefined) return false;
  const head = repo.headTree();
  const pathspec: CompiledPathspecMatcher = compilePathspecs(specs);
  let plan: RestorePlan | null;
  try {
    const all = sparseCandidatePaths(repo, marks, head, tree);
    if (all === null || hasNestedPaths(all)) return false;
    const selected = all.filter((path) => pathspec.matches(path));
    // Selected only if it is a submodule, which is the full checkout's to restore.
    if (all.some((path) => pathspec.matches(path, GITLINK) && !pathspec.matches(path))) {
      return false;
    }
    if (selected.length === 0) return true;
    const rows = hydrateSparseCandidates(repo, source, head, tree, selected);
    plan = rows === null ? null : planRestore(rows);
  } catch (error) {
    if (hasErrorCode(error, "E2BIG")) return false;
    throw error;
  }
  const blocked = plan?.writes.some(
    ({ index, worktree: file }) => index === undefined && file !== undefined,
  );
  if (plan === null || blocked === true) return false;
  applyWrites(repo, worktree, plan.writes);
  return true;
}
