import { GitError } from "../../common/errors.js";
import {
  gitParentPath,
  isExcluded,
  joinPath,
  relativeExcludeRoots,
  relativeTo,
} from "../../common/paths.js";
import { comparePaths } from "../../common/streams.js";
import { type IgnoreMatcher, loadIgnoreMatcher } from "../../ignore/index.js";
import { requireSharedMutationScope } from "../core/mutation-scope.js";
import type { Repository } from "../repository/repository.js";
import type { Worktree } from "../worktree/worktree.js";
import { compilePathspecs, walkWorktreeEntriesStream } from "../worktree/worktree-io.js";
import { statusStream } from "./status-core.js";
import { requireStatusCapacity, requireStatusWorktreePath } from "./status-full.js";
import { stagedIndex } from "./status-matrix.js";
import type { StatusOptions } from "./status-rows.js";
import {
  type CleanOptions,
  STATUS_MAX_DIRECTORIES,
  STATUS_MAX_PATHS,
  STATUS_WINDOW_ROWS,
} from "./status-types.js";

/**
 * Remove untracked paths, returning them as git's `clean -n` names them:
 * a directory removed whole keeps its trailing slash.
 *
 * Ignored files are never touched, and a directory holding one is not
 * removed whole — its untracked contents are removed around it, which is
 * what `git clean -d` does.
 *
 * Another repository's directory stays whole, and so does any entry named `.git`.
 */
export function clean(repo: Repository, worktree: Worktree, options: CleanOptions = {}): string[] {
  const index = stagedIndex(repo, STATUS_MAX_PATHS);
  const ignores =
    options.ignores ??
    loadIgnoreMatcher(worktree, repo.root, { excludeRoots: options.excludeRoots });
  const statusOptions: StatusOptions = {
    paths: options.paths,
    excludeRoots: options.excludeRoots,
    ignores,
    renames: false,
  };
  const collapsed = untrackedEntries(repo, worktree, statusOptions);
  if (options.directories !== true) {
    const files = collapsed.filter((entry) => !entry.endsWith("/"));
    // Only `paths` leads below an untracked directory.
    const above = new Set(files.flatMap(ancestorsOf));
    dropTracked(above, index);
    const nested = nestedRepositories(index, gitEntriesIn(repo, worktree, above));
    return removeAll(
      repo,
      worktree,
      files.filter((path) => !isGitEntry(path) && !isWithin(path, nested)),
      options,
    );
  }

  const snapshot = snapshotCleanWorktree(repo, worktree, options, ignores);
  const visible = new Set<string>(snapshot.visible);
  const untracked = [...visible].filter((path) => !index.has(path));
  const kept = [
    ...snapshot.ignored,
    ...snapshot.unselected,
    ...snapshot.protectedDirectories,
    ...snapshot.gitEntries,
  ];
  const nested = nestedRepositories(index, snapshot.gitEntries);
  const directories = cleanableDirectories(
    snapshot.directories,
    [...index.keys(), ...kept],
    new Set([...index.values()].flatMap((entry) => (entry.mode === 0o160000 ? [entry.path] : []))),
  );
  // As in Git, a directory in the place of a tracked file stays with all it holds, unless
  // something ignored and selected below it makes its content count one by one. Git does not
  // look into another repository for that.
  const opened = new Set(
    snapshot.opening.filter((path) => !isWithin(path, nested)).flatMap(ancestorsOf),
  );
  const replaced = new Set(
    snapshot.directories.filter((path) => index.has(path) && !opened.has(path)),
  );
  const entries = minimalCleanEntries([
    ...collapsed.flatMap((entry) => expandAroundKept(entry, untracked, kept)),
    ...directories.map((path) => `${path}/`),
  ]).filter((entry) => {
    const path = stripSlash(entry);
    return !isWithin(path, replaced) && !isWithin(path, nested) && !isGitEntry(path);
  });
  return removeAll(repo, worktree, entries, options);
}

/** The untracked half of `status`, which is what `clean` acts on. */
function untrackedEntries(repo: Repository, worktree: Worktree, options: StatusOptions): string[] {
  const out: string[] = [];
  for (const row of statusStream(repo, worktree, options)) {
    if (row.worktree === "?") {
      requireStatusCapacity(out.length, STATUS_MAX_PATHS, "clean untracked paths");
      out.push(row.path);
    }
  }
  return out.sort(comparePaths);
}

/**
 * A directory that holds an ignored file or a nested repository cannot go as a
 * unit, so replace it with the entries one level down and try again there.
 */
function expandAroundKept(entry: string, untracked: string[], kept: string[]): string[] {
  if (!entry.endsWith("/")) return [entry];
  const prefix = entry;
  if (!kept.some((path) => path.startsWith(prefix))) return [entry];
  const children = new Set<string>();
  for (const path of untracked) {
    if (!path.startsWith(prefix)) continue;
    const rest = path.slice(prefix.length);
    const slash = rest.indexOf("/");
    children.add(slash === -1 ? path : `${prefix}${rest.slice(0, slash)}/`);
  }
  return [...children].flatMap((child) => expandAroundKept(child, untracked, kept));
}

interface CleanWorktreeSnapshot {
  visible: string[];
  ignored: string[];
  /** The ignored directories, and the ignored files the pathspec selects. */
  opening: string[];
  /** For each directory below a selected one, a file the pathspec leaves out. */
  unselected: string[];
  directories: string[];
  protectedDirectories: string[];
  /** Every file or directory named `.git`. */
  gitEntries: string[];
}

/** Classify files and otherwise invisible empty directories in one paged traversal. */
function snapshotCleanWorktree(
  repo: Repository,
  worktree: Worktree,
  options: CleanOptions,
  ignores: IgnoreMatcher,
): CleanWorktreeSnapshot {
  const pathspec = compilePathspecs(options.paths);
  const visible: string[] = [];
  const ignored: string[] = [];
  const opening: string[] = [];
  const unselected = new Map<string, string>();
  const directories: string[] = [];
  const gitEntries: string[] = [];
  const selected = new Set<string>();
  const excludedPaths = relativeExcludeRoots(repo.root, options.excludeRoots);
  const protectedDirectories = [...excludedPaths];
  let retainedPaths = 0;
  const retain = (path: string): void => {
    requireStatusWorktreePath(path);
    requireStatusCapacity(retainedPaths, STATUS_MAX_PATHS, "clean snapshot paths");
    retainedPaths++;
  };
  if (protectedDirectories.length > STATUS_MAX_DIRECTORIES) {
    throw new GitError(
      "E2BIG",
      `clean protected directories exceed ${STATUS_MAX_DIRECTORIES} entries`,
    );
  }
  for (const path of protectedDirectories) retain(path);

  const root = worktree.realpath(repo.root);
  let ignoredRoot: string | null = null;
  let after: string | undefined;
  while (true) {
    const page = worktree.scan(root, { after, limit: STATUS_WINDOW_ROWS });
    if (page.length === 0) break;
    for (const entry of page) {
      const path = relativeTo(root, entry.path);
      if (path === null || path === "") continue;
      if (ignoredRoot !== null && !path.startsWith(`${ignoredRoot}/`)) ignoredRoot = null;
      if (isExcluded(path, excludedPaths)) continue;
      if ((ignoredRoot === null || path === `${ignoredRoot}/.git`) && isGitEntry(path)) {
        if (isWithinGitEntry(path)) continue;
        retain(path);
        gitEntries.push(path);
        continue;
      }
      if (entry.type === "dir") {
        if (ignoredRoot !== null) continue;
        if (ignores.ignores(path, true)) {
          requireStatusCapacity(
            protectedDirectories.length,
            STATUS_MAX_DIRECTORIES,
            "clean protected directories",
          );
          retain(path);
          ignored.push(path);
          opening.push(path);
          protectedDirectories.push(path);
          ignoredRoot = path;
          continue;
        }
        // Git matches a pathspec against a directory's name with its slash.
        if (!pathspec.matches(`${path}/`)) continue;
        requireStatusCapacity(directories.length, STATUS_MAX_DIRECTORIES, "clean directories");
        retain(path);
        directories.push(path);
        selected.add(path);
        continue;
      }
      if (ignoredRoot !== null) continue;
      const matches = pathspec.matches(path);
      if (!matches && !isWithin(path, selected)) continue;
      const isIgnored = ignores.ignores(path, false);
      // A file its own name does not select keeps a selected directory from going whole.
      if (!matches && !isIgnored) {
        const parent = gitParentPath(path);
        if (unselected.has(parent)) continue;
        unselected.set(parent, path);
      } else if (isIgnored) {
        ignored.push(path);
        if (matches) opening.push(path);
      } else visible.push(path);
      retain(path);
    }
    const tail = page[page.length - 1];
    if (tail === undefined || page.length < STATUS_WINDOW_ROWS) break;
    after = tail.path;
  }
  return {
    visible,
    ignored,
    opening,
    unselected: [...unselected.values()],
    directories,
    protectedDirectories,
    gitEntries,
  };
}

/** Whether the path is named `.git`, or lies below such an entry. */
function isGitEntry(path: string): boolean {
  return `/${path}/`.includes("/.git/");
}

function isWithinGitEntry(path: string): boolean {
  return isGitEntry(gitParentPath(path));
}

/** As in Git, a directory with tracked files below it is no repository of its own. */
function nestedRepositories(
  index: ReadonlyMap<string, unknown>,
  gitEntries: readonly string[],
): Set<string> {
  const nested = new Set(gitEntries.map(gitParentPath).filter((path) => path !== ""));
  dropTracked(nested, index);
  return nested;
}

/** The `.git` entries directly in the directories; the walk enters only what leads to them. */
function gitEntriesIn(
  repo: Repository,
  worktree: Worktree,
  directories: ReadonlySet<string>,
): string[] {
  if (directories.size === 0) return [];
  const root = worktree.realpath(repo.root);
  const leads = new Set([...directories].flatMap((path) => [path, ...ancestorsOf(path)]));
  const entries: string[] = [];
  const pruneDirectory = (path: string) => !leads.has(relativeTo(root, path) ?? "");
  for (const entry of worktree.scanStream(root, { pruneDirectory })) {
    const path = relativeTo(root, entry.path);
    if (path?.endsWith("/.git") && directories.has(gitParentPath(path))) entries.push(path);
  }
  return entries;
}

function dropTracked(directories: Set<string>, index: ReadonlyMap<string, unknown>): void {
  for (const path of index.keys()) {
    if (directories.size === 0) return;
    for (const above of ancestorsOf(path)) directories.delete(above);
  }
}

/** Include empty directories that status cannot report because Git tracks no directories. */
function cleanableDirectories(
  directories: string[],
  protectedPaths: string[],
  gitlinks: ReadonlySet<string>,
): string[] {
  const protectedDirectories = new Set<string>();
  const protect = (path: string): void => {
    for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) {
      const directory = path.slice(0, slash);
      if (protectedDirectories.has(directory)) continue;
      requireStatusCapacity(
        protectedDirectories.size,
        STATUS_MAX_DIRECTORIES,
        "clean protected directories",
      );
      protectedDirectories.add(directory);
    }
  };
  for (const path of protectedPaths) protect(path);
  return directories.filter((path) => !protectedDirectories.has(path) && !isWithin(path, gitlinks));
}

function ancestorsOf(path: string): string[] {
  const ancestors: string[] = [];
  for (let parent = gitParentPath(path); parent !== ""; parent = gitParentPath(parent)) {
    ancestors.push(parent);
  }
  return ancestors;
}

function isWithin(path: string, roots: ReadonlySet<string>): boolean {
  if (roots.size === 0) return false;
  for (let parent = path; parent !== ""; parent = gitParentPath(parent)) {
    if (roots.has(parent)) return true;
  }
  return false;
}

function minimalCleanEntries(entries: string[]): string[] {
  const sorted = entries.sort(comparePaths);
  const out: string[] = [];
  let directory: string | null = null;
  for (const entry of sorted) {
    if (directory !== null && entry.startsWith(directory)) continue;
    const previous = out[out.length - 1];
    if (entry === previous) continue;
    requireStatusCapacity(out.length, STATUS_MAX_PATHS, "clean results");
    out.push(entry);
    directory = entry.endsWith("/") ? entry : null;
  }
  return out;
}

function removeAll(
  repo: Repository,
  worktree: Worktree,
  entries: string[],
  options: CleanOptions,
): string[] {
  if (options.dryRun === true) return entries;
  requireSharedMutationScope(repo.store.db, worktree);
  for (const entry of entries) {
    if (entry.endsWith("/")) removeDirectory(repo, worktree, stripSlash(entry));
    else worktree.unlink(joinPath(repo.root, entry));
  }
  return entries;
}

function stripSlash(path: string): string {
  return path.endsWith("/") ? path.slice(0, -1) : path;
}

function removeDirectory(repo: Repository, worktree: Worktree, directory: string): void {
  const contents = [
    // Walked as a root: as a pathspec, a name such as `[slug]` would be a pattern.
    ...walkWorktreeEntriesStream(worktree, joinPath(repo.root, directory), {
      includeIgnored: true,
      includeDirectories: true,
    }),
  ];
  // Directory rows matter on their own: a subtree may hold no file at all.
  const directories = new Set<string>([directory]);
  for (const { path, stat } of contents) {
    const inside = `${directory}/${path}`;
    if (stat.type !== "dir") worktree.unlink(joinPath(repo.root, inside));
    else directories.add(inside);
  }
  const deepestFirst = [...directories].sort((a, b) => {
    const depth = b.split("/").length - a.split("/").length;
    return depth === 0 ? comparePaths(a, b) : depth;
  });
  for (const path of deepestFirst) worktree.rmdir(joinPath(repo.root, path));
}
