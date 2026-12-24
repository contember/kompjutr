// A shell operand as the path the filesystem is given.
//
// The kernel walks a path component by component, so `link/..` is the parent of
// the directory `link` names, not of the link. Only the store knows which
// components are links, so a path with a `..` asks it once for the directory
// that `..` reaches. Commands join, compare, and slice the result as text,
// which is safe because no resolved path has a `..` left in it.

import { filesystemError, hasErrorCode } from "../../fs/errors.js";
import { basename, join, normalize } from "../../fs/path.js";
import type { Stat } from "../../fs/types.js";
import type { BoundedFs } from "./context.js";
import { isFilesystemError } from "./errno.js";

/** More distinct parents than one command names; past it the memory starts over. */
const REMEMBERED_MAX = 256;

/** The kernel refuses a longer path. */
const PATH_MAX = 4_096;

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
 * Whether a name comes before some `..` of the operand, so that what a command
 * moves or removes may change where it leads. A process keeps its working
 * directory, so a path that only climbs from there stays as it was.
 */
export function mayBeRerouted(operand: string): boolean {
  return (
    hasParentStep(operand) && !/^(\.{1,2}\/+)*\.\.$/.test(operand.slice(0, parentStepEnd(operand)))
  );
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
  const parent = mayBeRerouted(operand)
    ? base.fs.parents.at(base.fs, path.slice(0, end))
    : base.fs.parents.above(base, path.slice(0, end));
  if (parent === null) return path;
  const rest = normalize(path.slice(end));
  // Nothing follows the `..`, so the result must be the directory, never a link to it.
  return rest === "/" ? parent.real : join(parent.spelled, rest);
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

/** The store may throw for a `..` that leaves nothing or a file; to a caller that path is absent too. */
export function absentAsNull(read: () => Stat | null): Stat | null {
  try {
    return read();
  } catch (error) {
    if (hasErrorCode(error, "ENOENT") || hasErrorCode(error, "ENOTDIR")) return null;
    throw error;
  }
}

/**
 * Whether an operand is the path of an open file, asked of the store only when
 * their last names agree. A word such as `echo`'s may be a whole text.
 */
export function isSamePath(base: PathBase, operand: string, file: string): boolean {
  if (operand.length >= PATH_MAX) return false;
  return basename(operand) === basename(file) && resolve(base, operand) === file;
}

/**
 * The directories `..` led to, so `rm x/../*` asks once and not once per operand.
 * `BoundedFs` forgets what a call may have changed; the executor forgets all
 * before each command, since `git` writes on its own.
 */
export class ParentDirectories {
  readonly #found = new Map<string, Parent>();
  readonly #refused = new Set<string>();
  #cwd: { readonly path: string; readonly real: string | null } | null = null;
  #rerouted = false;

  forget(): void {
    this.#found.clear();
    this.#refused.clear();
    this.#cwd = null;
    this.#rerouted = false;
  }

  /** After a call that may have taken away a link or a directory on the way. */
  forgetRerouted(): void {
    this.#found.clear();
    this.#refused.clear();
    this.#rerouted = true;
  }

  /** After a call that may have made what was missing. */
  forgetRefused(): void {
    this.#refused.clear();
  }

  /** The directory `path`, whose last component is `..`, names; null when refused. */
  at(fs: BoundedFs, path: string): Parent | null {
    const known = this.#found.get(path);
    if (known !== undefined) return known;
    if (this.#refused.has(path)) return null;
    const real = realpathOrNull(fs, path);
    if (real === null) {
      if (this.#refused.size >= REMEMBERED_MAX) this.#refused.clear();
      this.#refused.add(path);
      return null;
    }
    return this.#remember(fs, path, real);
  }

  /**
   * The same for a path that only climbs from the working directory. A process
   * keeps that directory, so it is asked for once, whatever the command moves.
   */
  above({ fs, cwd }: PathBase, path: string): Parent | null {
    if (this.#cwd?.path !== cwd) this.#cwd = { path: cwd, real: realpathOrNull(fs, cwd) };
    const { real } = this.#cwd;
    if (real === null) return null;
    return (
      this.#found.get(path) ??
      this.#remember(fs, path, normalize(`${real}/${path.slice(cwd.length)}`))
    );
  }

  #remember(fs: BoundedFs, path: string, real: string): Parent {
    const lexical = normalize(path);
    // A link in the text may have been replaced since, so only the real path is safe then.
    const same = real === lexical || (!this.#rerouted && realpathOrNull(fs, lexical) === real);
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
