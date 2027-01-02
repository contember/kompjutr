import { utf8 } from "../../common/bytes.js";
import { CorruptError, GitError } from "../../common/errors.js";
import { isExcluded, lowerBoundPath, relativeTo } from "../../common/paths.js";
import { joinSorted, joinSorted3 } from "../../common/streams.js";
import { type IgnoreMatcher, loadIgnoreMatcher } from "../../ignore/index.js";
import { MAX_INDEX_PATH_BYTES } from "../../store/schema/schema.js";
import type { Repository } from "../repository/repository.js";
import { treeStream } from "../tree/tree-stream.js";
import { ignoresUntracked, isGitEntry, isRepositoryMark } from "../worktree/git-entries.js";
import { OpenGitlinks } from "../worktree/gitlinks.js";
import type { Worktree } from "../worktree/worktree.js";
import {
  createWorktreeHashCursor,
  type WorktreePath,
  walkWorktreeEntriesStream,
  walkWorktreeStream,
} from "../worktree/worktree-io.js";
import {
  type ExactRenameClassification,
  ExactRenameClassifier,
  renameDetectionEnabled,
} from "./rename-detection.js";
import {
  type BufferedStatusRow,
  flushStatusRows,
  ignoredRow,
  matchesStatusPath,
  octalMode,
  renameRow,
  type StatusDetail,
  type StatusOptions,
  statusIndexGroups,
  trackedRow,
  unmergedRow,
  untrackedRow,
} from "./status-rows.js";
import type { FullStatusTrackerSeed } from "./status-sparse-tracker.js";
import { STATUS_MAX_DIRECTORIES, STATUS_MAX_PATHS, STATUS_WINDOW_ROWS } from "./status-types.js";

interface StatusIndexSnapshot {
  trackedDirs: Set<string>;
  /** Index paths only; a path left in HEAD alone is not tracked here. */
  trackedPaths: Set<string>;
  /** Prepass index paths in scan order, kept only when `trackedDirs` is not. */
  orderedIndexPaths: string[] | null;
  retainsTrackedPaths: boolean;
}

export interface FullStatusPrepass {
  snapshot: StatusIndexSnapshot;
  excluded: ExcludedRoot[];
  renames: ExactRenameClassification | undefined;
}

export function fullStatusPrepass(
  repo: Repository,
  headTreeOid: string | null,
  options: StatusOptions,
): FullStatusPrepass {
  const collapse = (options.untrackedFiles ?? "normal") === "normal";
  const excluded = excludedRoots(repo.root, options.excludeRoots);
  const includeTrackedPaths = collapse || excluded.length > 0;
  if (!renameDetectionEnabled(repo, "status", options.renames)) {
    return {
      snapshot: snapshotStatusIndex(repo, collapse, includeTrackedPaths),
      excluded,
      renames: undefined,
    };
  }

  const snapshot = emptyStatusIndexSnapshot(includeTrackedPaths, collapse);
  const classifier = new ExactRenameClassifier();
  let classifying = true;
  for (const row of joinSorted(
    treeStream(repo, headTreeOid),
    statusIndexGroups(repo.checkout.indexScan()),
    {
      left: (entry) => entry.path,
      right: (entry) => entry.path,
    },
  )) {
    if (row.right !== undefined) retainStatusIndexPath(snapshot, row.right.path, collapse);
    if (!classifying || !matchesStatusPath(row.path, options) || row.right?.kind === "unmerged") {
      continue;
    }
    const head = row.left;
    const index = row.right?.entry;
    let retained = true;
    if (head !== undefined && index === undefined && isRenameMode(head.mode)) {
      requireStatusWorktreePath(row.path);
      retained = classifier.addSource({ path: row.path, mode: head.mode, oid: head.oid });
    } else if (head === undefined && index !== undefined && index.mode !== 0o160000) {
      retained = classifier.addDestination({
        path: row.path,
        mode: octalMode(index.mode),
        oid: index.oid,
      });
    }
    if (!retained) {
      classifying = false;
      if (!collapse && !includeTrackedPaths) break;
    }
  }
  return { snapshot, excluded, renames: classifier.finish() };
}

export function* applyStatusRenames(
  rows: Iterable<StatusDetail>,
  classification: ExactRenameClassification | undefined,
): Generator<StatusDetail> {
  if (classification === undefined || classification.kind === "fallback") {
    yield* rows;
    return;
  }
  const sources = new Set(classification.renames.map((rename) => rename.source.path));
  const destinations = new Map(
    classification.renames.map((rename) => [rename.destination.path, rename]),
  );
  for (const row of rows) {
    if (sources.has(row.path) && row.ignored !== true && row.worktree !== "?") continue;
    const rename = destinations.get(row.path);
    if (rename === undefined) {
      yield row;
      continue;
    }
    if (row.ignored === true || row.unmerged === true || row.renamed === true) {
      throw new CorruptError("status rename destination is not an ordinary staged addition");
    }
    yield renameRow(rename, row);
  }
}

function isRenameMode(mode: string): boolean {
  return mode === "100644" || mode === "100755" || mode === "120000";
}

export function* statusStreamInternal(
  repo: Repository,
  worktree: Worktree,
  options: StatusOptions,
  headTreeOid: string | null,
  prepass: FullStatusPrepass,
  seed?: FullStatusTrackerSeed,
): Generator<StatusDetail> {
  const untrackedMode = options.untrackedFiles ?? "normal";
  const collapse = untrackedMode === "normal";
  const { excluded, snapshot } = prepass;
  const ignores =
    options.ignores ??
    loadIgnoreMatcher(worktree, repo.root, { excludeRoots: options.excludeRoots });
  const prunable = prunableExcludeRoots(excluded, snapshot);
  const excludedPaths = excluded.map((root) => root.relative);
  const buffered: BufferedStatusRow[] = [];
  const hashCursor = createWorktreeHashCursor(prunable);
  let sourceRows = 0;
  let collapsedIgnored: string | null = null;
  let collapsedUntracked: string | null = null;
  const gitlinks = new OpenGitlinks();
  const observeUntracked = (candidate: string): void => {
    seed?.observeUntracked(candidate);
    if (untrackedMode === "no" || gitlinks.covers(candidate)) return;
    if (isGitEntry(candidate) && !isRepositoryMark(candidate)) return;
    const ignored = ignoresUntracked(ignores, candidate);
    if (isExcluded(candidate, excludedPaths) || (options.includeIgnored !== true && ignored))
      return;
    requireStatusWorktreePath(candidate);

    let path = candidate;
    if (collapse) {
      if (
        (collapsedIgnored !== null && path.startsWith(`${collapsedIgnored}/`)) ||
        (!ignored && collapsedUntracked !== null && path.startsWith(`${collapsedUntracked}/`))
      ) {
        return;
      }
      const directory = ignored
        ? shallowestIgnoredDirectory(path, snapshot.trackedDirs, ignores)
        : shallowestUntrackedDirectory(path, snapshot.trackedDirs);
      // Git matches a pathspec against a directory's name with its slash.
      if (directory !== null && matchesStatusPath(`${directory}/`, options)) {
        if (ignored) collapsedIgnored = directory;
        else collapsedUntracked = directory;
        path = `${directory}/`;
      }
    }
    if (
      !isGitEntry(path) &&
      (matchesStatusPath(path, options) || matchesStatusPath(candidate, options)) &&
      // git hides a directory standing where the index still has a file; a staged
      // deletion (HEAD only) does not hide it.
      (!collapse || !path.endsWith("/") || !snapshot.trackedPaths.has(stripSlash(path)))
    ) {
      buffered.push({ kind: "ready", detail: ignored ? ignoredRow(path) : untrackedRow(path) });
    }
  };

  for (const row of joinSorted3(
    treeStream(repo, headTreeOid),
    statusIndexGroups(repo.checkout.indexScan()),
    worktreeEntries(repo, worktree, options, ignores, prunable, snapshot, seed === undefined),
    { a: (entry) => entry.path, b: (entry) => entry.path, c: (entry) => entry.path },
  )) {
    sourceRows++;
    if (row.b?.kind === "tracked" && row.b.entry.mode === 0o160000) gitlinks.add(row.path);
    if (row.a !== undefined || row.b !== undefined) {
      const indexMode = row.b?.kind === "tracked" ? row.b.entry.mode : undefined;
      const matches = matchesStatusPath(row.path, options, indexMode ?? row.a?.mode);
      if (matches || seed !== undefined) {
        if (matches && row.a !== undefined) requireStatusWorktreePath(row.path);
        const detail: BufferedStatusRow | null =
          row.b?.kind === "unmerged"
            ? { kind: "ready", detail: unmergedRow(row.b, row.c) }
            : trackedRow(row.path, row.a, row.b?.entry, row.c);
        if (row.b?.kind === "unmerged") seed?.observeConflict(row.path);
        else seed?.observeTracked(row.a, row.b?.entry, row.c, detail);
        if (matches && detail !== null) buffered.push(detail);
      }
      if (row.b === undefined && row.c !== undefined) observeUntracked(row.path);
    } else if (row.c !== undefined) {
      observeUntracked(row.path);
    }

    if (sourceRows >= STATUS_WINDOW_ROWS) {
      yield* flushStatusRows(repo, worktree, buffered, seed, false, undefined, hashCursor);
      sourceRows = 0;
    }
  }
  yield* flushStatusRows(repo, worktree, buffered, seed, false, undefined, hashCursor);
  seed?.finish();
}

export function worktreeFiles(
  repo: Repository,
  worktree: Worktree,
  options: StatusOptions,
): Generator<string> {
  return walkWorktreeStream(worktree, repo.root, worktreeWalkOptions(worktree, repo, options));
}

function worktreeEntries(
  repo: Repository,
  worktree: Worktree,
  options: StatusOptions,
  ignores: IgnoreMatcher,
  excludeRoots: string[],
  snapshot: StatusIndexSnapshot,
  allowIgnoredPrune: boolean,
): Generator<WorktreePath> {
  return walkWorktreeEntriesStream(worktree, repo.root, {
    excludeRoots,
    pathspec: options.pathspec,
    ignores,
    // Tracked paths remain visible even when a later ignore rule matches.
    includeIgnored: true,
    pruneDirectory:
      allowIgnoredPrune && options.includeIgnored !== true && snapshot.retainsTrackedPaths
        ? (path) =>
            !isRepositoryMark(path) &&
            ignores.ignores(path, true) &&
            !hasTrackedPath(path, snapshot)
        : undefined,
  });
}

interface ExcludedRoot {
  absolute: string;
  relative: string;
}

function excludedRoots(root: string, roots: string[] | undefined): ExcludedRoot[] {
  return (roots ?? []).flatMap((candidate) => {
    const relative = relativeTo(root, candidate);
    return relative === null || relative === "" ? [] : [{ absolute: candidate, relative }];
  });
}

function prunableExcludeRoots(
  roots: readonly ExcludedRoot[],
  snapshot: StatusIndexSnapshot,
): string[] {
  return roots
    .filter((root) => !hasTrackedPath(root.relative, snapshot))
    .map((root) => root.absolute);
}

// A directory is pruned before the walk yields anything below it, so the
// merge stream has added no path under `root` yet: the prepass index decides.
function hasTrackedPath(root: string, snapshot: StatusIndexSnapshot): boolean {
  if (snapshot.trackedPaths.has(root) || snapshot.trackedDirs.has(root)) return true;
  const ordered = snapshot.orderedIndexPaths;
  if (ordered === null) return false;
  const prefix = `${root}/`;
  return ordered[lowerBoundPath(ordered, prefix)]?.startsWith(prefix) === true;
}

function worktreeWalkOptions(
  worktree: Worktree,
  repo: Repository,
  options: StatusOptions,
): {
  excludeRoots: string[] | undefined;
  pathspec: StatusOptions["pathspec"];
  ignores: IgnoreMatcher;
  includeIgnored: boolean | undefined;
} {
  return {
    excludeRoots: options.excludeRoots,
    pathspec: options.pathspec,
    ignores:
      options.ignores ??
      loadIgnoreMatcher(worktree, repo.root, { excludeRoots: options.excludeRoots }),
    includeIgnored: options.includeIgnored,
  };
}

/**
 * Snapshot one path per validated index group. Normal untracked collapsing
 * treats unmerged stages as tracked and needs every tracked directory early.
 */
function snapshotStatusIndex(
  repo: Repository,
  includeDirectories: boolean,
  includeTrackedPaths: boolean,
): StatusIndexSnapshot {
  const snapshot = emptyStatusIndexSnapshot(includeTrackedPaths, includeDirectories);
  if (!includeDirectories && !includeTrackedPaths) return snapshot;
  for (const group of statusIndexGroups(repo.checkout.indexScan())) {
    retainStatusIndexPath(snapshot, group.path, includeDirectories);
  }
  return snapshot;
}

function emptyStatusIndexSnapshot(
  retainsTrackedPaths: boolean,
  includesDirectories: boolean,
): StatusIndexSnapshot {
  const trackedDirs = new Set<string>();
  const trackedPaths = new Set<string>();
  const orderedIndexPaths = retainsTrackedPaths && !includesDirectories ? [] : null;
  return { trackedDirs, trackedPaths, orderedIndexPaths, retainsTrackedPaths };
}

function retainStatusIndexPath(
  snapshot: StatusIndexSnapshot,
  path: string,
  includeDirectories: boolean,
): void {
  if (snapshot.retainsTrackedPaths && !snapshot.trackedPaths.has(path)) {
    requireStatusCapacity(snapshot.trackedPaths.size, STATUS_MAX_PATHS, "tracked paths");
    snapshot.trackedPaths.add(path);
    snapshot.orderedIndexPaths?.push(path);
  }
  if (!includeDirectories) return;
  for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) {
    const directory = path.slice(0, slash);
    if (snapshot.trackedDirs.has(directory)) continue;
    requireStatusCapacity(snapshot.trackedDirs.size, STATUS_MAX_DIRECTORIES, "tracked directories");
    snapshot.trackedDirs.add(directory);
  }
}

export function requireStatusCapacity(size: number, limit: number, label: string): void {
  if (size >= limit) throw new GitError("E2BIG", `${label} exceed ${limit} entries`);
}

export function requireStatusWorktreePath(path: string): void {
  if (path.length > MAX_INDEX_PATH_BYTES || utf8.encode(path).length > MAX_INDEX_PATH_BYTES) {
    throw new GitError("E2BIG", `worktree path exceeds ${MAX_INDEX_PATH_BYTES} UTF-8 bytes`);
  }
}

function shallowestUntrackedDirectory(file: string, tracked: Set<string>): string | null {
  const parts = file.split("/");
  for (let depth = 1; depth < parts.length; depth++) {
    const directory = parts.slice(0, depth).join("/");
    if (!tracked.has(directory)) return directory;
  }
  return null;
}

function shallowestIgnoredDirectory(
  file: string,
  tracked: Set<string>,
  ignores: IgnoreMatcher,
): string | null {
  const parts = file.split("/");
  for (let depth = 1; depth < parts.length; depth++) {
    const directory = parts.slice(0, depth).join("/");
    if (!tracked.has(directory) && ignores.ignores(directory, true)) return directory;
  }
  return null;
}

function stripSlash(path: string): string {
  return path.endsWith("/") ? path.slice(0, -1) : path;
}
