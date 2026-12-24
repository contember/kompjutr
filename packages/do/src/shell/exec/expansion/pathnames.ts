// Pathname expansion: the paths an unquoted pattern matches.

import { comparePaths, join, normalize } from "../../../fs/path.js";
import {
  compileGlob,
  escapeGlob,
  hasGlobMetacharacter,
  literalPrefix,
  sqlGlobFor,
  unescapeGlob,
} from "../glob.js";
import { hasParentStep, type PathBase, parentStepEnd, resolve } from "../operand-path.js";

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
  const parent = pattern.slice(0, end);
  const rest = pattern.slice(end);
  if (!hasGlobMetacharacter(parent)) {
    yield* matchBelow(unescapeGlob(parent), rest, base);
    return;
  }
  // Every directory the pattern before the `..` matches is entered and left again.
  // Bash joins such a match to the rest with one slash.
  const joined = rest.replace(/^\/+/, "/");
  const found: string[] = [];
  for (const match of expandGlob(parent.slice(0, -"/..".length), base)) {
    for (const path of matchBelow(`${match}/..`, joined, base)) found.push(path);
  }
  yield* found.sort(comparePaths);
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
