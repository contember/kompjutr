// Pathname expansion: the paths an unquoted pattern matches.

import { basename, comparePaths, join, normalize } from "../../../fs/path.js";
import type { ListCursor } from "../../../fs/types.js";
import { isFilesystemError } from "../errno.js";
import {
  compileGlob,
  escapeGlob,
  hasGlobMetacharacter,
  literalPrefix,
  sqlGlobFor,
  unescapeGlob,
} from "../glob.js";
import {
  hasParentStep,
  type PathBase,
  parentStepEnd,
  realpathOrNull,
  resolve,
  unresolved,
} from "../operand-path.js";
import { utf8Bytes } from "../utf8.js";
import { ARGUMENT_COUNT_MAX, argumentLimit } from "./failure.js";

const PATH_PAGE_MAX = 1_000;

/**
 * Paths matching `pattern`, relative to `cwd` when the pattern is relative.
 *
 * A trailing slash admits directories only, and each match ends with one.
 */
export function* expandGlob(pattern: string, base: PathBase): Generator<string> {
  const named = pattern.replace(/\/+$/, "");
  if (named === pattern || parentStepEnd(named) === named.length) {
    yield* matchPattern(pattern, base);
    return;
  }
  yield* collected(directoriesOf(named, base), base);
}

/** The directories `pattern` matches, each spelled with a slash at the end. */
function* directoriesOf(pattern: string, base: PathBase): Generator<string> {
  const { entered, components } = stepsOf(pattern);
  const checked = hasGlobMetacharacter(components[components.length - 1] ?? "");
  for (const path of enter(entered, components, base)) {
    if (checked || isDirectory(path, base)) yield `${path}/`;
  }
}

/** `matches` in Bash's order, held against the run's limits until the last is taken. */
function* collected(matches: Iterable<string>, { fs }: PathBase): Generator<string> {
  const found: string[] = [];
  const releases: Array<() => void> = [];
  try {
    for (const match of matches) {
      if (found.length >= ARGUMENT_COUNT_MAX) throw argumentLimit();
      releases.push(fs.retained.retain(utf8Bytes(match), "pathname expansion"));
      found.push(match);
    }
    yield* found.sort(comparePaths);
  } finally {
    for (const release of releases) release();
  }
}

/**
 * A `..` stays in each match as typed and leads where the kernel takes it, so
 * the part after the last one is matched in the directory it reaches.
 */
function* matchPattern(pattern: string, base: PathBase): Generator<string> {
  const end = parentStepEnd(pattern);
  if (end === -1) {
    yield* matchGlob(pattern, base);
    return;
  }
  const rest = pattern.slice(end);
  const { entered, components } = stepsOf(pattern.slice(0, end));
  if (components.length === 0) {
    yield* matchBelow(entered, rest, base);
    return;
  }
  // Bash joins what follows the first matched name with single slashes.
  yield* collected(
    leaveAll(enter(entered, components, base), rest.replace(/^\/+/, "/"), base),
    base,
  );
}

/** The text before the first component to match, slashes as typed, and the components from there. */
function stepsOf(pattern: string): { entered: string; components: string[] } {
  const steps = pattern.split(/(?<=\/)(?=[^/])/);
  const first = steps.findIndex(hasGlobMetacharacter);
  const literal = first === -1 ? steps : steps.slice(0, first);
  const matched = first === -1 ? [] : steps.slice(first);
  return {
    entered: unescapeGlob(literal.join("")),
    components: matched.map((step) => step.replace(/\/+$/, "")),
  };
}

/** Matches of `rest` in each of the directories `parents` name. */
function* leaveAll(parents: Iterable<string>, rest: string, base: PathBase): Generator<string> {
  for (const parent of parents) yield* matchBelow(parent, rest, base);
}

/**
 * The paths that `components` spell below `entered`, each component a directory
 * to pass through. A name is matched in the directory the ones before it lead
 * to, so a link among them is followed.
 */
function* enter(entered: string, components: readonly string[], base: PathBase): Generator<string> {
  const at = components.findIndex(hasGlobMetacharacter);
  const pattern = components[at];
  if (pattern === undefined) {
    yield `${entered}${components.map(unescapeGlob).join("/")}`;
    return;
  }
  const literal = components.slice(0, at).map((name) => `${unescapeGlob(name)}/`);
  const directory = `${entered}${literal.join("")}`;
  const matcher = compileGlob(pattern);
  const rest = components.slice(at + 1);
  for (const name of subdirectories(directory, base)) {
    if (!matcher.test(name)) continue;
    if (rest.length === 0) yield `${directory}${name}`;
    else yield* enter(`${directory}${name}/`, rest, base);
  }
}

/** The names in `directory` that are directories or links to one. */
function* subdirectories(directory: string, base: PathBase): Generator<string> {
  const real = realpathOrNull(base.fs, unresolved(base.cwd, directory));
  if (real === null || !isDirectory(real, base)) return;
  let after: ListCursor | undefined;
  for (;;) {
    const limit = PATH_PAGE_MAX;
    const page = base.fs.listEntries(real, after === undefined ? { limit } : { after, limit });
    for (const { entry } of page.items) {
      if (entry === null || entry.type === "file") continue;
      if (entry.type === "dir" || isDirectory(entry.path, base)) yield basename(entry.path);
    }
    if (page.next === null) return;
    after = page.next;
  }
}

function isDirectory(path: string, { fs, cwd }: PathBase): boolean {
  try {
    return fs.statTarget(unresolved(cwd, path))?.type === "dir";
  } catch (error) {
    if (isFilesystemError(error)) return false;
    throw error;
  }
}

/** Matches of `rest` in the directory `parent` names; `parent` ends with a `..`. */
function* matchBelow(parent: string, rest: string, base: PathBase): Generator<string> {
  const directory = resolve(base, parent);
  if (hasParentStep(directory)) return;
  const name = rest.replace(/^\/+/, "");
  const prefix = `${parent}${rest.slice(0, rest.length - name.length)}`;
  if (hasGlobMetacharacter(name)) {
    for (const match of matchGlob(name, { fs: base.fs, cwd: directory })) yield `${prefix}${match}`;
    return;
  }
  const text = unescapeGlob(name);
  if (text === "" || base.fs.stat(join(directory, text)) !== null) yield `${prefix}${text}`;
}

/**
 * The matches of a pattern without a `..`.
 *
 * The SQL GLOB narrows and JS decides, because SQLite's `*` crosses `/` and
 * a shell's does not. Over the ceiling the narrowing is dropped and the
 * subtree is scanned instead — correct either way, only slower.
 */
function* matchGlob(pattern: string, { fs, cwd }: PathBase): Generator<string> {
  const isAbsolute = pattern.startsWith("/");
  // The working directory is a literal; only the pattern may hold metacharacters.
  const absolute = isAbsolute ? normalize(pattern) : join(escapeGlob(cwd), pattern);
  const literal = literalPrefix(pattern);
  const directory = literal.includes("/") ? literal.slice(0, literal.lastIndexOf("/")) : "";
  const root = isAbsolute ? normalize(directory || "/") : join(cwd, directory);
  const matcher = compileGlob(absolute);
  const displayRoot = isAbsolute ? null : directory;

  const sql = sqlGlobFor(absolute);
  if (sql !== null) {
    let after: string | undefined;
    for (;;) {
      const page = fs.globPage(
        root,
        sql,
        after === undefined ? { limit: PATH_PAGE_MAX } : { after, limit: PATH_PAGE_MAX },
      );
      for (const path of page.paths) {
        if (matcher.test(path)) yield projectGlobMatch(path, root, displayRoot);
      }
      if (page.next === null) return;
      after = page.next;
    }
  }

  let after: string | undefined;
  for (;;) {
    const page = fs.scan(
      root,
      after === undefined ? { limit: PATH_PAGE_MAX } : { after, limit: PATH_PAGE_MAX },
    );
    for (const entry of page) {
      if (matcher.test(entry.path)) yield projectGlobMatch(entry.path, root, displayRoot);
    }
    if (page.length < PATH_PAGE_MAX) return;
    after = page[page.length - 1]?.path;
    if (after === undefined) return;
  }
}

function projectGlobMatch(path: string, root: string, displayRoot: string | null): string {
  if (displayRoot === null) return path;
  const suffix = root === "/" ? path.slice(1) : path.slice(root.length + 1);
  if (displayRoot === "") return suffix;
  return `${displayRoot}/${suffix}`;
}
