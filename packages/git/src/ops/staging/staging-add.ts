import { GitError, hasErrorCode, PathspecNotFoundError } from "../../common/errors.js";
import {
  comparePaths,
  gitParentPath,
  isExcluded,
  joinPath,
  relativeExcludeRoots,
} from "../../common/paths.js";
import { joinSorted } from "../../common/streams.js";
import { type IgnoreMatcher, loadIgnoreMatcher } from "../../ignore/index.js";
import { applyIndexOwned } from "../../store/checkout/checkout.js";
import {
  type IndexScanOptions,
  type IndexSink,
  type IndexStore,
  indexScanOwned,
} from "../../store/index.js";
import type { GitContext } from "../core/context.js";
import type { Repository } from "../repository/repository.js";
import { type GitlinksAbove, indexGitlinksAbove } from "../worktree/gitlinks.js";
import { uniquePathspecs, withoutClosingSlash } from "../worktree/pathspec-prefix.js";
import type { Worktree } from "../worktree/worktree.js";
import {
  type CompiledPathspecMatcher,
  compilePathspecs,
  hasGlobSyntax,
  indexMatchesStat,
  type Pathspec,
  pathspecPath,
  type WorktreePath,
  walkWorktreeEntriesStream,
} from "../worktree/worktree-io.js";
import {
  type AddIndexSnapshot,
  type AddOperationLimits,
  addIndexSource,
  boundedAddWorktreeRows,
  retainStageCandidate,
  type StageCandidateBatch,
  stageCandidates,
} from "./staging-add-stage.js";
import { trackedAddSources } from "./staging-add-tracker.js";
import {
  assertSelectedPathspecsMatch,
  selectAddPaths,
  selectedWorktreeFiles,
} from "./staging-selected.js";

const ADD_WINDOW_ROWS = 1000;
const ADD_MAX_ROWS_PER_STREAM = 50_000;

export interface AddOptions {
  /** Repo-relative pathspecs. Empty is a no-op, like `git add` with no arguments. */
  paths: Pathspec[];
  /** Stage every change under the repository, ignoring `paths`. */
  all?: boolean;
  /** Restrict `all` to paths already in the index — `add -u` and `commit -a`. */
  trackedOnly?: boolean;
  /** Stage a path even when `.gitignore` matches it. */
  force?: boolean;
  /**
   * Roots of nested repositories, from `nestedRoots(context, repo.root)`.
   * The caller resolves these before entering the staging operation.
   */
  excludeRoots?: string[];
}

/** The two sorted inputs one add merges. */
export interface AddSources {
  index: AddIndexSnapshot;
  worktree: Iterable<WorktreePath>;
}

export type AddLiteralPathsResult =
  | { outcome: "staged" }
  | { outcome: "ignored"; paths: readonly string[] };

/**
 * Stage working-tree changes into the index.
 *
 * A pathspec stages removals under it too, the way `git add <dir>` has
 * since git 2.0; `all` does the same across the whole repository.
 */
export function add(
  repo: Repository,
  worktree: Worktree,
  options: AddOptions,
  context?: Pick<GitContext, "selectedPaths" | "sparseWorkspace">,
  index: IndexStore = repo.checkout,
): void {
  repo.store.runScratchAwareOperation(() => {
    runAdd(repo, worktree, options, normalizeAddSpecs(options.paths), context, index);
  });
}

/** Stage already-normalized literal paths without rewriting their bytes. */
export function addLiteralPaths(
  repo: Repository,
  worktree: Worktree,
  options: AddOptions,
  context?: Pick<GitContext, "selectedPaths" | "sparseWorkspace">,
): AddLiteralPathsResult {
  return repo.store.runScratchAwareOperation(() => {
    if (options.all === true) {
      throw new GitError("EINVAL", "literal add requires explicit paths");
    }
    compilePathspecs(options.paths);
    const specs = uniquePathspecs(
      options.paths.map((raw) => {
        const spec = withoutClosingSlash(raw);
        if (spec !== raw) requireDirectory(repo, worktree, pathspecPath(spec));
        return spec;
      }),
    );
    const preflight =
      options.force === true
        ? { ignored: [] }
        : preflightLiteralAdd(repo, worktree, specs.map(pathspecPath), options.excludeRoots);
    runAdd(repo, worktree, options, specs, context, repo.checkout, preflight.ignores);
    return preflight.ignored.length === 0
      ? { outcome: "staged" }
      : { outcome: "ignored", paths: preflight.ignored };
  });
}

function runAdd(
  repo: Repository,
  worktree: Worktree,
  options: AddOptions,
  specs: Pathspec[],
  context: Pick<GitContext, "selectedPaths" | "sparseWorkspace"> | undefined,
  index: IndexStore,
  preloadedIgnores?: IgnoreMatcher,
): void {
  const all = options.all === true;
  if (!all && specs.length === 0) return;

  const limits: AddOperationLimits = {
    worktreeRows: 0,
  };
  const apply = (body: (sink: IndexSink) => void): void => applyIndexOwned(index, body);
  const force = options.force === true;
  let loadedIgnores = preloadedIgnores;
  const ignores = (): IgnoreMatcher => {
    loadedIgnores ??= loadIgnoreMatcher(worktree, repo.root, {
      excludeRoots: options.excludeRoots,
    });
    return loadedIgnores;
  };
  const trackedOnly = all && options.trackedOnly === true;
  let isTracked: ((path: string) => boolean) | undefined;
  let ignoresFail = false;
  // Git enters neither an ignored directory nor, for `-u`, an untracked one, unless the
  // index holds a path below it.
  const skipsDirectory = (path: string): boolean => {
    isTracked ??= trackedDirectories(index);
    if (isTracked(path)) return false;
    if (trackedOnly) return true;
    if (ignoresFail) return false;
    try {
      return ignores().ignores(path, true);
    } catch (error) {
      // Rules past their limits fail the add only once a file needs them.
      if (!hasErrorCode(error, "E2BIG")) throw error;
      ignoresFail = true;
      return false;
    }
  };
  const pruneDirectory = force && !trackedOnly ? undefined : skipsDirectory;
  let pathspec: CompiledPathspecMatcher | undefined;
  pathspec = all ? undefined : compilePathspecs(specs);
  const gitlinksAbove = indexGitlinksAbove(index);
  if (!all) assertOutsideGitlinks(gitlinksAbove, specs.map(pathspecPath));
  if (!all && pathspec !== undefined) {
    const selected =
      index === repo.checkout && !specs.some(hasGlobSyntax)
        ? selectAddPaths(repo, specs.map(pathspecPath), context)
        : null;
    // A selection is unavailable when a spec has a symlink ancestor, so that
    // case always reaches the check below.
    if (selected !== null) {
      assertSelectedPathspecsMatch(specs.map(pathspecPath), selected);
      applyAdd(
        repo,
        worktree,
        options,
        {
          index: addIndexSource(selected.index, pathspec),
          worktree: selectedWorktreeFiles(selected.worktree, pathspec),
        },
        pathspec,
        force,
        apply,
        limits,
        ignores,
        gitlinksAbove,
      );
      return;
    }
    assertNoSymlinkLeadingPath(repo, worktree, specs.map(pathspecPath));
    assertPathspecsMatch(repo, worktree, specs, index, options.excludeRoots, pruneDirectory);
  }

  // A forced add needs ignored files the tracker may never have recorded.
  const wholeTree = all || (specs.length === 1 && specs[0] === "");
  if (wholeTree && !force && index === repo.checkout && (options.excludeRoots?.length ?? 0) === 0) {
    const tracked = trackedAddSources(repo, context?.sparseWorkspace);
    if (tracked !== null) {
      applyAdd(
        repo,
        worktree,
        options,
        {
          index: addIndexSource(tracked.index, pathspec),
          worktree: tracked.worktree,
        },
        pathspec,
        force,
        apply,
        limits,
        ignores,
        gitlinksAbove,
      );
      return;
    }
  }

  const walked = walkWorktreeEntriesStream(worktree, repo.root, {
    pathspec,
    excludeRoots: options.excludeRoots,
    includeIgnored: true,
    pruneDirectory,
    maxScanRows: ADD_MAX_ROWS_PER_STREAM,
  });
  applyAdd(
    repo,
    worktree,
    options,
    {
      index: addIndexSource(indexScanOwned(index), pathspec),
      worktree: walked,
    },
    pathspec,
    force,
    apply,
    limits,
    ignores,
    gitlinksAbove,
  );
}

/** Merge both inputs and hand every change to the sink `apply` opens. */
export function applyAdd(
  repo: Repository,
  worktree: Worktree,
  options: AddOptions,
  sources: AddSources,
  pathspec: CompiledPathspecMatcher | undefined,
  force: boolean,
  apply: (body: (sink: IndexSink) => void) => void,
  limits: AddOperationLimits,
  ignores: () => IgnoreMatcher,
  gitlinksAbove: GitlinksAbove,
): void {
  const isIgnored = (path: string): boolean => !force && ignores().ignores(path, false);
  const excluded = relativeExcludeRoots(repo.root, options.excludeRoots);
  const trackedOnly = options.all === true && options.trackedOnly === true;
  const pending: StageCandidateBatch = {
    rows: [],
  };
  apply((sink) => {
    const flush = (): void => stageCandidates(repo, worktree, pending, sink, gitlinksAbove);
    for (const row of joinSorted(
      boundedAddWorktreeRows(sources.worktree, limits),
      sources.index.paths,
      { left: (entry) => entry.path, right: (entry) => entry.path },
    )) {
      // `add -u` stages only what the index holds, staged-new paths included.
      if (trackedOnly && row.right === undefined) continue;
      const existing = row.right?.entry;

      if (row.left !== undefined) {
        if (row.right === undefined && isExcluded(row.path, excluded)) continue;
        if (row.right === undefined && isIgnored(row.path)) continue;
        const conflicted = row.right?.conflicted ?? false;
        if (!conflicted && existing !== undefined && indexMatchesStat(existing, row.left.stat)) {
          continue;
        }
        retainStageCandidate(pending, {
          path: row.path,
          existing,
          worktree: row.left,
          conflicted,
        });
        if (pending.rows.length >= ADD_WINDOW_ROWS) flush();
        continue;
      }

      // A conflict-only path has no stage-zero row but still needs removal.
      if (row.right === undefined) continue;
      if (pathspec !== undefined && !pathspec.matches(row.path)) continue;
      // Checkout makes no directory for a submodule, so its absence is no removal.
      if (existing?.mode === 0o160000) continue;
      flush();
      sink.remove(row.path);
    }
    flush();
  });
}

/** Repo-relative pathspecs, without the "./" and trailing-slash noise. */
function normalizeAddSpecs(paths: readonly Pathspec[]): Pathspec[] {
  return uniquePathspecs(
    paths.map((raw) => {
      if (typeof raw !== "string") return raw;
      let spec = raw.trim();
      while (spec.startsWith("./")) spec = spec.slice(2);
      if (!hasGlobSyntax(spec)) spec = spec.replace(/\/+$/, "");
      return spec === "." ? "" : spec;
    }),
  );
}

/** As Git does, a glob is refused too when its text names a gitlink's directory. */
function assertOutsideGitlinks(gitlinksAbove: GitlinksAbove, specs: readonly string[]): void {
  for (const [spec, gitlink] of gitlinksAbove(specs)) {
    throw new GitError("EPATHSPEC", `pathspec '${spec}' is in submodule '${gitlink}'`);
  }
}

interface LiteralAddPreflight {
  ignored: string[];
  ignores?: IgnoreMatcher;
}

function preflightLiteralAdd(
  repo: Repository,
  worktree: Worktree,
  specs: readonly string[],
  excludeRoots: readonly string[] | undefined,
): LiteralAddPreflight {
  const excluded = relativeExcludeRoots(repo.root, excludeRoots);
  const ignored: string[] = [];
  let ignores: IgnoreMatcher | undefined;
  for (const spec of specs) {
    if (spec === "" || isExcluded(spec, excluded)) continue;
    const absolute = joinPath(repo.root, spec);
    const stat = worktree.stat(absolute);
    if (stat === null || (stat.type !== "dir" && literalSelectionIsExactTracked(repo, spec))) {
      continue;
    }
    ignores ??= loadIgnoreMatcher(worktree, repo.root, { excludeRoots: [...(excludeRoots ?? [])] });
    if (ignores.ignores(spec, stat.type === "dir")) {
      ignored.push(spec);
    }
  }
  ignored.sort(comparePaths);
  return { ignored, ignores };
}

/** In Git `a/` selects no file `a`, neither on disk nor in the index. */
function requireDirectory(repo: Repository, worktree: Worktree, path: string): void {
  const stat = worktree.stat(joinPath(repo.root, path));
  const isFile = stat === null ? literalSelectionIsExactTracked(repo, path) : stat.type !== "dir";
  if (isFile) throw new PathspecNotFoundError(path);
}

function literalSelectionIsExactTracked(repo: Repository, spec: string): boolean {
  const entries = indexScanOwned(repo.checkout, { prefix: spec, pageSize: 1 });
  try {
    const exact = entries.next();
    return exact.done !== true && exact.value.path === spec;
  } finally {
    entries.return?.();
  }
}

/**
 * Git refuses a pathspec whose leading directory is a symlink instead of
 * staging through it. The walk stops at the first component that is not a
 * directory, as Git's `has_symlink_leading_path` does.
 */
function assertNoSymlinkLeadingPath(
  repo: Repository,
  worktree: Worktree,
  specs: readonly string[],
): void {
  for (const spec of specs) {
    for (let at = spec.indexOf("/"); at > 0; at = spec.indexOf("/", at + 1)) {
      const stat = worktree.stat(joinPath(repo.root, spec.slice(0, at)));
      if (stat?.type === "symlink") {
        throw new GitError("EPATHSPEC", `pathspec '${spec}' is beyond a symbolic link`);
      }
      if (stat?.type !== "dir") break;
    }
  }
}

/**
 * Real git exits 128 with `pathspec '<x>' did not match any files`. A path
 * that exists but is ignored is not that case: `add` skips it silently,
 * which is what isomorphic-git does and therefore what Computer promises.
 *
 * Checked before the walk, and in O(pathspecs): anything the walk would
 * match lives under a directory that exists on disk, and anything tracked
 * shows up in a prefix scan of the index. Neither needs the whole tree.
 */
function assertPathspecsMatch(
  repo: Repository,
  worktree: Worktree,
  specs: Pathspec[],
  index: IndexStore,
  excludeRoots: readonly string[] | undefined,
  pruneDirectory: ((path: string) => boolean) | undefined,
): void {
  const globSpecs = specs.filter(hasGlobSyntax);
  const globMatches = new Map<Pathspec, boolean>();
  if (globSpecs.length > 0) {
    const matchers = globSpecs.map((spec) => compilePathspecs([spec]));
    const matched = matchers.map(() => false);
    const excluded = relativeExcludeRoots(repo.root, excludeRoots);
    const check = (path: string): void => {
      for (let index = 0; index < matchers.length; index++) {
        if (matched[index]) continue;
        if (matchers[index]?.matchesEntry(path)) matched[index] = true;
      }
    };
    let indexRows = 0;
    for (const entry of indexScanOwned(index)) {
      if (indexRows++ >= ADD_MAX_ROWS_PER_STREAM) {
        throw new GitError("E2BIG", `add index scan exceeds ${ADD_MAX_ROWS_PER_STREAM} rows`);
      }
      if (!isExcluded(entry.path, excluded)) check(entry.path);
      if (matched.every(Boolean)) break;
    }
    if (!matched.every(Boolean)) {
      for (const entry of walkWorktreeEntriesStream(worktree, repo.root, {
        excludeRoots: excludeRoots === undefined ? undefined : [...excludeRoots],
        includeIgnored: true,
        pruneDirectory,
        maxScanRows: ADD_MAX_ROWS_PER_STREAM,
      })) {
        check(entry.path);
        if (matched.every(Boolean)) break;
      }
    }
    for (let index = 0; index < globSpecs.length; index++) {
      const spec = globSpecs[index];
      if (spec !== undefined) globMatches.set(spec, matched[index] === true);
    }
  }
  for (const spec of specs) {
    if (hasGlobSyntax(spec)) {
      if (!globMatches.get(spec)) throw new PathspecNotFoundError(pathspecPath(spec));
      continue;
    }
    if (spec === "") continue;
    const path = pathspecPath(spec);
    const absolute = joinPath(repo.root, path);
    const stat = worktree.stat(absolute);
    if (stat !== null) continue;
    if (isTrackedPrefix(index, path)) continue;
    throw new PathspecNotFoundError(path);
  }
}

/** A test for directories that hold a tracked path; it asks the index past the bounded set. */
function trackedDirectories(index: IndexStore): (path: string) => boolean {
  const directories = new Set<string>();
  for (const { path } of indexScanOwned(index)) {
    let parent = gitParentPath(path);
    while (parent !== "" && !directories.has(parent)) {
      if (directories.size >= ADD_MAX_ROWS_PER_STREAM)
        return (path) => isTrackedDirectory(index, path);
      directories.add(parent);
      parent = gitParentPath(parent);
    }
  }
  return (path) => directories.has(path);
}

/** Whether the index holds a path below this one; the scan starts past siblings such as `a-b`. */
function isTrackedDirectory(index: IndexStore, path: string): boolean {
  return hasIndexRow(index, { prefix: path, after: { path: `${path}/`, stage: 3 }, pageSize: 1 });
}

/** Whether the index holds the path, or one below it. */
function isTrackedPrefix(index: IndexStore, path: string): boolean {
  return hasIndexRow(index, { prefix: path, pageSize: 1 });
}

function hasIndexRow(index: IndexStore, options: IndexScanOptions): boolean {
  const entries = indexScanOwned(index, options);
  try {
    return entries.next().done !== true;
  } finally {
    entries.return?.();
  }
}
