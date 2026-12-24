// Pathname expansion: the paths an unquoted pattern matches.

import { basename, comparePaths, join, normalize } from "../../../fs/path.js";
import type { ListCursor } from "../../../fs/types.js";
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
 * A `..` stays in each match as typed and leads where the kernel takes it, so
 * the part after the last one is matched in the directory it reaches.
 */
export function* expandGlob(pattern: string, base: PathBase): Generator<string> {
  const end = parentStepEnd(pattern);
  if (end === -1) {
    yield* matchGlob(pattern, base);
    return;
  }
  const rest = pattern.slice(end);
  const steps = pattern.slice(0, end).split(/(?<=\/)(?=[^/])/);
  const first = steps.findIndex(hasGlobMetacharacter);
  if (first === -1) {
    yield* matchBelow(unescapeGlob(steps.join("")), rest, base);
    return;
  }
  // Bash joins what follows the first matched name with single slashes.
  const joined = rest.replace(/^\/+/, "/");
  const components = steps.slice(first).map((step) => step.replace(/\/+$/, ""));
  const found: string[] = [];
  const releases: Array<() => void> = [];
  try {
    for (const parent of enter(unescapeGlob(steps.slice(0, first).join("")), components, base)) {
      for (const path of matchBelow(parent, joined, base)) {
        if (found.length >= ARGUMENT_COUNT_MAX) throw argumentLimit();
        releases.push(base.fs.retained.retain(utf8Bytes(path), "pathname expansion"));
        found.push(path);
      }
    }
    yield* found.sort(comparePaths);
  } finally {
    for (const release of releases) release();
  }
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
  for (const name of passable(directory, base)) {
    if (matcher.test(name)) yield* enter(`${directory}${name}/`, components.slice(at + 1), base);
  }
}

/** The names in `directory` a path may go on through: anything but a regular file. */
function* passable(directory: string, { fs, cwd }: PathBase): Generator<string> {
  const real = realpathOrNull(fs, unresolved(cwd, directory));
  if (real === null || fs.stat(real)?.type !== "dir") return;
  let after: ListCursor | undefined;
  for (;;) {
    const limit = PATH_PAGE_MAX;
    const page = fs.listEntries(real, after === undefined ? { limit } : { after, limit });
    for (const { entry } of page.items) {
      if (entry !== null && entry.type !== "file") yield basename(entry.path);
    }
    if (page.next === null) return;
    after = page.next;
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
