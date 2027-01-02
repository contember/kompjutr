import { GitError } from "../../common/errors.js";
import { comparePaths, joinSorted } from "../../common/streams.js";
import { type IgnoreMatcher, loadIgnoreMatcher } from "../../ignore/index.js";
import { contentIdKey, type IndexEntry, indexScanOwned } from "../../store/index.js";
import { matchesPaths, sameTreeEntry, type TargetEntry } from "../checkout/checkout.js";
import type { Repository } from "../repository/repository.js";
import { treeStream } from "../tree/tree-stream.js";
import { gitModeFor, type Worktree } from "../worktree/worktree.js";
import {
  createWorktreeHashCursor,
  hashWorktreePaths,
  indexMatchesStat,
  type WorktreeHashCursor,
  type WorktreePath,
  walkWorktreeEntriesStream,
} from "../worktree/worktree-io.js";

const CHECKOUT_GUARD_BATCH = 1_000;
/** A refusal names this many paths of each kind; the rest are counted. */
const MAX_REPORTED_BLOCKERS = 100;

export interface CheckoutBlockers {
  /** The first tracked paths, in path order, carrying uncommitted work the checkout would discard. */
  tracked: string[];
  /** The first untracked files, in path order, the target tree would write over. */
  untracked: string[];
  /** Tracked blockers beyond `tracked`; absent when none were left out. */
  trackedOmitted?: number;
  /** Untracked blockers beyond `untracked`; absent when none were left out. */
  untrackedOmitted?: number;
}

/** A refusal's path list, visibly truncated when blockers were left out. */
export function describeBlockers(paths: readonly string[], omitted: number | undefined): string {
  const listed = paths.join(", ");
  return omitted === undefined ? listed : `${listed}, and ${omitted} more`;
}

export interface CheckoutBlockerLimits {
  maxRows: number;
  rows: number;
  maxHashCandidates: number;
  hashCandidates: number;
}

export interface CheckoutPathSelection {
  matches(path: string, mode?: string | number): boolean;
}

export interface CheckoutGuard {
  /** The tree the working tree is checked out at; HEAD's tree when omitted. */
  baselineTree?: string | null;
  tree: string | null;
  paths?: string[] | CheckoutPathSelection;
  prune: boolean;
  limits?: CheckoutBlockerLimits;
  excludeRoots?: string[];
  /**
   * `hard-reset` intentionally discards tracked edits, as a sequencer reset does.
   * `merge` is Git's one-way `reset --merge`: a changed index entry needs a
   * worktree file that matches it or is gone, and unmerged paths reset regardless.
   */
  mode: "checkout" | "merge" | "hard-reset";
  /**
   * Git's two-way merge, for a checkout applied with the same `baselineTree`:
   * a path the baseline and target agree on keeps its staged state, and a
   * staged deletion the target would change refuses. The guard records what
   * that checkout needs here.
   */
  carry?: CarryFindings;
}

/** What the guard learns for the two-way merge its checkout then applies. */
export interface CarryFindings {
  /** The index differs from the baseline; otherwise the carry is the target itself. */
  staged: boolean;
  /** Kept staged files a taken path below replaces; one per such collision. */
  replaced: Set<string>;
}

/**
 * What stands between the working tree and `guard.tree`. git refuses a
 * checkout for two separate reasons and says so in two separate messages, so
 * they are kept apart here.
 *
 * "Uncommitted" covers both halves: a file differing from the index, and an
 * index entry differing from HEAD. Either would be lost, and only the first
 * is what `dirtyPaths` can see on its own.
 */
export function checkoutBlockers(
  repo: Repository,
  worktree: Worktree,
  guard: CheckoutGuard,
): CheckoutBlockers {
  const baselineTree = guard.baselineTree === undefined ? repo.headTree() : guard.baselineTree;
  const { tree, paths, prune, limits } = guard;
  const excludeRoots = guard.excludeRoots ?? [];
  const discardTrackedChanges = guard.mode === "hard-reset";
  const resetMerge = guard.mode === "merge";
  const tracked = new BlockerList();
  const untracked = new BlockerList();
  const dirtyCandidates: GuardCandidate[] = [];
  const pendingTargets: PendingTarget[] = [];
  const pendingTrackedPaths: PendingTarget[] = [];
  const untrackedAncestors: PendingTarget[] = [];
  const hashCursor = createWorktreeHashCursor(excludeRoots);
  const carry = guard.carry === undefined ? undefined : new CarryCollisions(guard.carry);
  let ignores: IgnoreMatcher | undefined;
  const isIgnored = (path: string): boolean => {
    ignores ??= loadIgnoreMatcher(worktree, repo.root, { excludeRoots });
    return ignores.ignores(path, false);
  };
  const retainUntracked = (path: string): void => {
    if (!isIgnored(path)) retainBlocker(untracked, path);
  };

  for (const row of checkoutGuardRows(repo, worktree, baselineTree, tree, excludeRoots)) {
    if (limits !== undefined) {
      if (limits.rows >= limits.maxRows) {
        throw new GitError("E2BIG", `checkout guard exceeds ${limits.maxRows} source rows`);
      }
      limits.rows++;
    }
    expireRanges(pendingTargets, row.path);
    expireRanges(pendingTrackedPaths, row.path);
    expireRanges(untrackedAncestors, row.path);
    carry?.expire(row.path);
    // A path with conflict stages is tracked; Git protects only paths the index lacks.
    if (row.worktree !== undefined && row.index === undefined && !row.unmerged) {
      for (let index = pendingTargets.length - 1; index >= 0; index--) {
        const pending = pendingTargets[index]!;
        if (!row.path.startsWith(`${pending.path}/`)) continue;
        if (!isIgnored(row.path)) {
          pendingTargets.splice(index, 1);
          retainBlocker(untracked, pending.path);
        }
        break;
      }
      for (let index = pendingTrackedPaths.length - 1; index >= 0; index--) {
        const pending = pendingTrackedPaths[index]!;
        if (!row.path.startsWith(`${pending.path}/`)) continue;
        if (!isIgnored(row.path)) {
          pendingTrackedPaths.splice(index, 1);
          retainBlocker(untracked, pending.path);
        }
        break;
      }
      if (row.target === undefined) retainRange(untrackedAncestors, row.path);
    }

    const target = row.target;
    const existing = row.index;
    const selected =
      paths === undefined || Array.isArray(paths)
        ? matchesPaths(row.path, paths)
        : paths.matches(row.path, target?.mode ?? existing?.mode);
    if (!selected) continue;

    if (carry !== undefined) {
      if (
        row.unmerged ||
        (existing === undefined ? row.head !== undefined : differsFromHead(existing, row.head))
      ) {
        carry.findings.staged = true;
      }
      if (sameTreeEntry(target, row.head)) {
        if (existing === undefined) continue;
        const taken = carry.takenAbove(row.path);
        if (taken === undefined) {
          carry.keep(row.path, row.worktree !== undefined);
          continue;
        }
        if (taken.gitlink) {
          // Git keeps both, an index no tree can hold; dropping the staged work would lose it.
          retainBlocker(tracked, row.path);
          continue;
        }
        // A taken file replaces this kept entry; git allows it only without local changes.
        if (row.worktree === undefined || indexMatchesStat(existing, row.worktree.stat)) continue;
        dirtyCandidates.push({ entry: existing, worktree: row.worktree });
        if (dirtyCandidates.length >= CHECKOUT_GUARD_BATCH) {
          flushGuardCandidates(repo, worktree, dirtyCandidates, tracked, limits, hashCursor);
        }
        continue;
      }
      if (target !== undefined) {
        const keptOnDisk = carry.take(row.path, target.mode === "160000");
        if (keptOnDisk !== undefined) retainBlocker(untracked, keptOnDisk);
      }
      if (existing === undefined && target !== undefined && row.head !== undefined) {
        retainBlocker(tracked, row.path);
        continue;
      }
    }
    if (target === undefined) {
      // Only the checkout that prunes would remove this path.
      if (!prune || existing === undefined) continue;
    } else if (existing === undefined) {
      if (row.unmerged) {
        if (row.worktree === undefined) retainRange(pendingTrackedPaths, row.path);
        continue;
      }
      const ancestor = findAncestor(untrackedAncestors, row.path);
      if (ancestor !== undefined) {
        untrackedAncestors.splice(untrackedAncestors.indexOf(ancestor), 1);
        retainUntracked(ancestor.path);
      } else if (row.worktree !== undefined) {
        retainUntracked(row.path);
      } else {
        // A directory in a gitlink's place stays as it is.
        if (target.mode !== "160000") retainRange(pendingTargets, row.path);
      }
      continue;
    }

    if (existing === undefined) continue;
    const changesIndex =
      target === undefined ||
      existing.oid !== target.oid ||
      existing.mode !== Number.parseInt(target.mode, 8);
    const ancestor = changesIndex ? findAncestor(untrackedAncestors, row.path) : undefined;
    if (ancestor !== undefined) {
      untrackedAncestors.splice(untrackedAncestors.indexOf(ancestor), 1);
      if (discardTrackedChanges) retainUntracked(ancestor.path);
      else retainBlocker(tracked, row.path);
      continue;
    }
    if (discardTrackedChanges) {
      if (target !== undefined && target.mode !== "160000" && row.worktree === undefined) {
        retainRange(pendingTrackedPaths, row.path);
      }
      continue;
    }
    if (changesIndex && !resetMerge && differsFromHead(existing, row.head)) {
      retainBlocker(tracked, row.path);
      continue;
    }
    if (!changesIndex) continue;
    if (row.worktree === undefined) {
      const replaces = target !== undefined && target.mode !== "160000";
      if (existing.mode !== 0o160000 || replaces) retainRange(pendingTrackedPaths, row.path);
      continue;
    }
    if (indexMatchesStat(existing, row.worktree.stat)) continue;
    dirtyCandidates.push({ entry: existing, worktree: row.worktree });
    if (dirtyCandidates.length >= CHECKOUT_GUARD_BATCH) {
      flushGuardCandidates(repo, worktree, dirtyCandidates, tracked, limits, hashCursor);
    }
  }
  flushGuardCandidates(repo, worktree, dirtyCandidates, tracked, limits, hashCursor);
  const blockers: CheckoutBlockers = { tracked: tracked.first(), untracked: untracked.first() };
  if (tracked.omitted() > 0) blockers.trackedOmitted = tracked.omitted();
  if (untracked.omitted() > 0) blockers.untrackedOmitted = untracked.omitted();
  return blockers;
}

/** Keeps the first blockers in path order and counts the rest, so a refusal stays bounded. */
class BlockerList {
  #paths: string[] = [];
  #total = 0;

  add(path: string): void {
    this.#total++;
    this.#paths.push(path);
    if (this.#paths.length >= 2 * MAX_REPORTED_BLOCKERS) this.#trim();
  }

  first(): string[] {
    this.#trim();
    return this.#paths;
  }

  omitted(): number {
    return this.#total - Math.min(this.#total, MAX_REPORTED_BLOCKERS);
  }

  #trim(): void {
    this.#paths.sort(comparePaths);
    if (this.#paths.length > MAX_REPORTED_BLOCKERS) this.#paths.length = MAX_REPORTED_BLOCKERS;
  }
}

interface CheckoutGuardRow {
  path: string;
  target: TargetEntry | undefined;
  head: TargetEntry | undefined;
  index: IndexEntry | undefined;
  /** The index holds conflict stages for this path. */
  unmerged: boolean;
  worktree: WorktreePath | undefined;
}

interface GuardIndexRow {
  path: string;
  stageZero: IndexEntry | undefined;
  unmerged: boolean;
}

/** One row per indexed path: its stage-0 entry and whether conflict stages exist. */
function* guardIndexRows(entries: Iterable<IndexEntry>): Generator<GuardIndexRow> {
  let pending: GuardIndexRow | undefined;
  for (const entry of entries) {
    if (pending !== undefined && pending.path !== entry.path) {
      yield pending;
      pending = undefined;
    }
    pending ??= { path: entry.path, stageZero: undefined, unmerged: false };
    if (entry.stage === 0) pending.stageZero = entry;
    else pending.unmerged = true;
  }
  if (pending !== undefined) yield pending;
}

function* checkoutGuardRows(
  repo: Repository,
  worktree: Worktree,
  baselineTree: string | null,
  tree: string | null,
  excludeRoots: string[],
): Generator<CheckoutGuardRow> {
  const trees = joinSorted(treeStream(repo, tree), treeStream(repo, baselineTree), {
    left: (entry) => entry.path,
    right: (entry) => entry.path,
  });
  const current = joinSorted(
    guardIndexRows(indexScanOwned(repo.checkout)),
    walkWorktreeEntriesStream(worktree, repo.root, { excludeRoots }),
    { left: (entry) => entry.path, right: (entry) => entry.path },
  );
  for (const row of joinSorted(trees, current, {
    left: (entry) => entry.path,
    right: (entry) => entry.path,
  })) {
    const target = row.left?.left;
    const head = row.left?.right;
    const index = row.right?.left;
    const worktreeEntry = row.right?.right;
    yield {
      path: row.path,
      target,
      head,
      index: index?.stageZero,
      unmerged: index?.unmerged === true,
      worktree: worktreeEntry,
    };
  }
}

interface GuardCandidate {
  entry: IndexEntry;
  worktree: WorktreePath;
}

interface PendingTarget {
  path: string;
  upper: string;
}

interface TakenLeaf extends PendingTarget {
  gitlink: boolean;
}

interface KeptLeaf extends PendingTarget {
  onDisk: boolean;
}

/**
 * File/directory collisions between staged entries a switch keeps and paths it
 * takes from the target. A taken file replaces kept entries below it; a taken
 * path below a kept file replaces that file, which git refuses while the file
 * is still on disk.
 */
class CarryCollisions {
  readonly #taken: TakenLeaf[] = [];
  readonly #kept: KeptLeaf[] = [];

  constructor(readonly findings: CarryFindings) {}

  expire(path: string): void {
    expireRanges(this.#taken, path);
    expireRanges(this.#kept, path);
  }

  takenAbove(path: string): TakenLeaf | undefined {
    return findAncestor(this.#taken, path);
  }

  keep(path: string, onDisk: boolean): void {
    this.#kept.push({ path, upper: `${path}0`, onDisk });
  }

  /** Record a taken path; returns the kept file it replaces when that file is on disk. */
  take(path: string, gitlink: boolean): string | undefined {
    this.#taken.push({ path, upper: `${path}0`, gitlink });
    const kept = findAncestor(this.#kept, path);
    if (kept === undefined) return undefined;
    this.#kept.splice(this.#kept.indexOf(kept), 1);
    this.findings.replaced.add(kept.path);
    return kept.onDisk ? kept.path : undefined;
  }
}

function retainBlocker(paths: BlockerList, path: string): void {
  paths.add(path);
}

function retainRange(ranges: PendingTarget[], path: string): void {
  ranges.push({ path, upper: `${path}0` });
}

function expireRanges(ranges: PendingTarget[], path: string): void {
  while (ranges.length > 0 && comparePaths(path, ranges[ranges.length - 1]!.upper) >= 0) {
    ranges.pop();
  }
}

function findAncestor<T extends PendingTarget>(ranges: T[], path: string): T | undefined {
  for (let index = ranges.length - 1; index >= 0; index--) {
    const range = ranges[index]!;
    if (path.startsWith(`${range.path}/`)) return range;
  }
  return undefined;
}

function flushGuardCandidates(
  repo: Repository,
  worktree: Worktree,
  candidates: GuardCandidate[],
  tracked: BlockerList,
  limits: CheckoutBlockerLimits | undefined,
  hashCursor: WorktreeHashCursor,
): void {
  if (candidates.length === 0) return;
  const identities = repo.store.lookupBlobIds(
    candidates.flatMap((candidate) =>
      candidate.worktree.stat.contentId === null ? [] : [candidate.worktree.stat.contentId],
    ),
  );
  const needsHash: GuardCandidate[] = [];
  for (const candidate of candidates) {
    const contentId = candidate.worktree.stat.contentId;
    const mapped = contentId === null ? undefined : identities.get(contentIdKey(contentId));
    if (
      mapped === candidate.entry.oid &&
      candidate.entry.mode === Number.parseInt(gitModeFor(candidate.worktree.stat), 8)
    ) {
      continue;
    }
    needsHash.push(candidate);
  }
  if (limits !== undefined && needsHash.length > 0) {
    if (needsHash.length > limits.maxHashCandidates - limits.hashCandidates) {
      throw new GitError(
        "E2BIG",
        `checkout guard hashing exceeds ${limits.maxHashCandidates} paths`,
      );
    }
    limits.hashCandidates += needsHash.length;
  }
  const hashed = hashWorktreePaths(
    repo,
    worktree,
    needsHash.map((candidate) => candidate.worktree),
    { write: false },
    hashCursor,
  );
  const dirty = new Set<string>();
  for (const candidate of needsHash) {
    const actual = hashed.get(candidate.entry.path);
    if (
      actual === undefined ||
      actual.oid !== candidate.entry.oid ||
      Number.parseInt(actual.mode, 8) !== candidate.entry.mode
    ) {
      dirty.add(candidate.entry.path);
    }
  }
  for (const candidate of candidates) {
    if (dirty.has(candidate.entry.path)) retainBlocker(tracked, candidate.entry.path);
  }
  candidates.length = 0;
}

function differsFromHead(entry: IndexEntry, head: TargetEntry | undefined): boolean {
  if (head === undefined) return true;
  return entry.oid !== head.oid || entry.mode !== Number.parseInt(head.mode, 8);
}
