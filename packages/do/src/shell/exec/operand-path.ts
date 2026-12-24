// A shell operand as the path the filesystem is given.
//
// The kernel walks a path component by component, so `link/..` is the parent of
// the directory `link` names, not of the link. Only the store knows which
// components are links, so a path with a `..` asks it once for the directory
// that `..` reaches. Commands join, compare, and slice the result as text,
// which is safe because no resolved path has a `..` left in it.

import { filesystemError, hasErrorCode } from "../../fs/errors.js";
import { join, normalize } from "../../fs/path.js";
import type { Stat } from "../../fs/types.js";
import type { BoundedFs } from "./context.js";
import { isFilesystemError } from "./errno.js";

/** More distinct parents than one command names; past it the memory starts over. */
const REMEMBERED_MAX = 256;

/** The links the kernel follows in one path before it calls it a loop. */
const LINKS_MAX = 40;

/** Where paths are resolved from. */
export interface PathBase {
  readonly fs: BoundedFs;
  readonly cwd: string;
}

interface Parent {
  readonly real: string;
  /** The text answer when it names the same directory, else `real`. */
  readonly spelled: string;
}

/** Just past the last `..` component of `path`, or -1 when it has none. */
export function parentStepEnd(path: string): number {
  for (let end = path.length; end >= 2; ) {
    const at = path.lastIndexOf("..", end - 2);
    if (at === -1) return -1;
    const starts = at === 0 || path[at - 1] === "/";
    const ends = at + 2 === path.length || path[at + 2] === "/";
    if (starts && ends) return at + 2;
    end = at + 1;
  }
  return -1;
}

export function hasParentStep(path: string): boolean {
  return parentStepEnd(path) !== -1;
}

/**
 * The operand joined to cwd without lexical normalisation: `link/..` must
 * resolve the link first, and a trailing slash demands a directory. An empty
 * operand names cwd, as uutils' canonicalisation treats it.
 */
export function unresolved(cwd: string, operand: string): string {
  if (operand.startsWith("/")) return operand;
  if (operand === "") return cwd;
  return `${cwd}/${operand}`;
}

/**
 * The canonical path an operand names. Links are left in place, except that a
 * `..` leaves the directory a link before it leads to. When the kernel would
 * refuse a `..`, because what precedes it is missing, a file, or a loop, the
 * path is returned with that `..` still in it: every filesystem call then fails
 * as the kernel does, and `hasParentStep` tells the two apart.
 */
export function resolve(base: PathBase, operand: string): string {
  const path = unresolved(base.cwd, operand);
  const end = parentStepEnd(path);
  if (end === -1) return normalize(path);
  const parent = base.fs.parents.at(base.fs, path.slice(0, end));
  if (parent === null || followsTooManyLinks(base.fs, path)) return path;
  const rest = normalize(path.slice(end));
  // Nothing follows the `..`, so the result must be the directory, never a link to it.
  return rest === "/" ? parent.real : join(parent.spelled, rest);
}

/**
 * Each call to the store counts links anew, so a path split at its `..` could
 * follow more than the kernel does. Only a path this long is worth the lookup.
 */
function followsTooManyLinks(fs: BoundedFs, path: string): boolean {
  if (path.split("/").length <= LINKS_MAX) return false;
  try {
    fs.realpath(path.slice(0, path.lastIndexOf("/")));
  } catch (error) {
    if (hasErrorCode(error, "ELOOP")) return true;
    if (!isFilesystemError(error)) throw error;
  }
  return false;
}

/**
 * The path of an entry about to be created, for the store calls that flatten a
 * `..` in it as text. Throws the kernel's refusal of a `..` it cannot take.
 */
export function newName(fs: BoundedFs, path: string): string {
  const resolved = resolve({ fs, cwd: "/" }, path);
  if (!hasParentStep(resolved)) return resolved;
  fs.realpath(resolved);
  throw filesystemError("ENOENT", "no such file or directory", path);
}

/** The store throws for a `..` that leaves nothing; to a caller that path is absent too. */
export function absentAsNull(read: () => Stat | null): Stat | null {
  try {
    return read();
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) return null;
    throw error;
  }
}

/**
 * The directories `..` led to, so `rm ../*` asks once and not once per operand.
 * `BoundedFs` forgets them before a call that may take away a link or a
 * directory, and the executor before each command, since `git` writes on its own.
 */
export class ParentDirectories {
  readonly #found = new Map<string, Parent>();

  forget(): void {
    this.#found.clear();
  }

  /** The directory `path`, whose last component is `..`, names; null when refused. */
  at(fs: BoundedFs, path: string): Parent | null {
    const known = this.#found.get(path);
    if (known !== undefined) return known;
    const real = realpathOrNull(fs, path);
    if (real === null) return null;
    const lexical = normalize(path);
    const same = real === lexical || realpathOrNull(fs, lexical) === real;
    const parent = { real, spelled: same ? lexical : real };
    if (this.#found.size >= REMEMBERED_MAX) this.#found.clear();
    this.#found.set(path, parent);
    return parent;
  }
}

/** The kernel's answer for `path`, or null when it refuses it. */
export function realpathOrNull(fs: BoundedFs, path: string): string | null {
  try {
    return fs.realpath(path);
  } catch (error) {
    if (isFilesystemError(error)) return null;
    throw error;
  }
}
