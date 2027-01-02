import { GitError } from "../../common/errors.js";
import { gitParentPath } from "../../common/paths.js";
import {
  contentIdKey,
  type IndexEntry,
  type IndexSink,
  type IndexStore,
} from "../../store/index.js";
import { sharedRepoStoreMutations } from "../../store/repository/shared.js";
import type { Repository } from "../repository/repository.js";
import { gitModeFor, type Worktree } from "../worktree/worktree.js";
import {
  type CompiledPathspecMatcher,
  hashExactWorktreePaths,
  indexEntryFor,
  indexMatchesStat,
  type WorktreePath,
} from "../worktree/worktree-io.js";

const ADD_MAX_ROWS_PER_STREAM = 50_000;

export interface AddIndexPath {
  path: string;
  entry: IndexEntry | undefined;
  conflicted: boolean;
}

export interface AddIndexSnapshot {
  paths: Iterable<AddIndexPath>;
}

export interface AddOperationLimits {
  worktreeRows: number;
}

export interface StageCandidate {
  path: string;
  existing: IndexEntry | undefined;
  worktree: WorktreePath;
  conflicted: boolean;
}

export interface StageCandidateBatch {
  rows: StageCandidate[];
}

/** Which of `paths` lie below a gitlink of the index, each with that gitlink. */
export type GitlinksAbove = (paths: readonly string[]) => ReadonlyMap<string, string>;

export function indexGitlinksAbove(index: IndexStore): GitlinksAbove {
  return (paths) => {
    const ancestors = new Set<string>();
    for (const path of paths) {
      for (let parent = gitParentPath(path); parent !== ""; parent = gitParentPath(parent)) {
        if (ancestors.has(parent)) break;
        ancestors.add(parent);
      }
    }
    const below = new Map<string, string>();
    if (ancestors.size === 0) return below;
    const gitlinks = index.indexGitlinks(ancestors);
    if (gitlinks.size === 0) return below;
    for (const path of paths) {
      for (let parent = gitParentPath(path); parent !== ""; parent = gitParentPath(parent)) {
        if (gitlinks.has(parent)) below.set(path, parent);
      }
    }
    return below;
  };
}

export function addIndexSource(
  entries: Iterable<IndexEntry>,
  pathspec: CompiledPathspecMatcher | undefined,
): AddIndexSnapshot {
  return { paths: groupedAddIndexRows(entries, pathspec) };
}

function* groupedAddIndexRows(
  entries: Iterable<IndexEntry>,
  pathspec: CompiledPathspecMatcher | undefined,
): Generator<AddIndexPath> {
  let current: AddIndexPath | null = null;
  for (const entry of entries) {
    if (pathspec !== undefined && !pathspec.matches(entry.path)) continue;
    if (current === null || current.path !== entry.path) {
      if (current !== null) yield current;
      current = {
        path: entry.path,
        entry: entry.stage === 0 ? entry : undefined,
        conflicted: entry.stage !== 0,
      };
    } else if (entry.stage === 0) {
      current.entry = entry;
    } else current.conflicted = true;
  }
  if (current !== null) yield current;
}

export function* boundedAddWorktreeRows(
  entries: Iterable<WorktreePath>,
  limits: AddOperationLimits,
): Generator<WorktreePath> {
  for (const entry of entries) {
    if (limits.worktreeRows >= ADD_MAX_ROWS_PER_STREAM) {
      throw new GitError("E2BIG", `add worktree scan exceeds ${ADD_MAX_ROWS_PER_STREAM} rows`);
    }
    limits.worktreeRows++;
    yield entry;
  }
}

export function stageCandidates(
  repo: Repository,
  worktree: Worktree,
  candidates: StageCandidateBatch,
  sink: IndexSink,
  gitlinksAbove: GitlinksAbove,
): void {
  if (candidates.rows.length === 0) return;
  try {
    const above = gitlinksAbove(
      candidates.rows.flatMap((row) => (row.existing === undefined ? [row.path] : [])),
    );
    const rows = candidates.rows.filter((row) => !above.has(row.path));
    const identities = repo.store.lookupBlobIds(
      rows.flatMap((row) => {
        if (row.existing !== undefined && indexMatchesStat(row.existing, row.worktree.stat))
          return [];
        const contentId = row.worktree.stat.contentId;
        return contentId === null ? [] : [contentId];
      }),
    );
    const unresolved: WorktreePath[] = [];
    const mapped = new Map<string, string>();
    for (const row of rows) {
      if (row.existing !== undefined && indexMatchesStat(row.existing, row.worktree.stat)) continue;
      const contentId = row.worktree.stat.contentId;
      const oid = contentId === null ? undefined : identities.get(contentIdKey(contentId));
      if (oid === undefined) {
        unresolved.push(row.worktree);
      } else {
        mapped.set(row.path, oid);
      }
    }
    const mutations = sharedRepoStoreMutations(repo.store);
    mutations.objectTableOwned().freshen([...mapped.values()]);
    // Every candidate carries a stat read in this operation; re-scanning up to it costs O(tree).
    const hashes = hashExactWorktreePaths(repo, worktree, unresolved);
    mutations.upsertBlobIdsOwned(
      [...hashes.values()].flatMap((hashed) => {
        const contentId = hashed.stat.contentId;
        return contentId === null ? [] : [{ contentId, oid: hashed.oid }];
      }),
    );

    for (const row of rows) {
      let update: IndexEntry | null = null;
      if (row.existing !== undefined && indexMatchesStat(row.existing, row.worktree.stat)) {
        update = indexEntryFor(row.path, {
          oid: row.existing.oid,
          mode: row.existing.mode.toString(8).padStart(6, "0"),
          stat: row.worktree.stat,
        });
      } else {
        const hashed = hashes.get(row.path);
        const oid = mapped.get(row.path);
        if (hashed !== undefined) update = indexEntryFor(row.path, hashed);
        else if (oid !== undefined) {
          update = indexEntryFor(row.path, {
            oid,
            mode: gitModeFor(row.worktree.stat),
            stat: row.worktree.stat,
          });
        }
      }
      if (update === null) {
        if (row.existing !== undefined || row.conflicted) sink.remove(row.path);
        continue;
      }
      if (row.conflicted) sink.remove(row.path);
      if (row.existing === undefined) sink.putReplacing(update);
      else sink.put(update);
    }
  } finally {
    candidates.rows.length = 0;
  }
}

export function retainStageCandidate(batch: StageCandidateBatch, candidate: StageCandidate): void {
  batch.rows.push(candidate);
}
