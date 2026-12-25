// A shell operand as the path the filesystem is given.
//
// The kernel walks a path component by component, so `link/..` is the parent of
// the directory `link` names, not of the link. Only the store knows which
// components are links, so a path with a `..` asks it once for the directory
// that `..` reaches. Commands join, compare, and slice the result as text,
// which is safe because no resolved path has a `..` left in it.

import { filesystemError, hasErrorCode } from "../../fs/errors.js";
import { basename, dirname, join, normalize } from "../../fs/path.js";
import type { Stat } from "../../fs/types.js";
import type { BoundedFs } from "./context.js";
import { isFilesystemError } from "./errno.js";

/** More distinct parents than one command names; past it the memory starts over. */
const REMEMBERED_MAX = 256;

/** The first `..` of an operand that starts by leaving the working directory. */
const CLIMB = /^(?:\.\/+)*\.\.(?=\/|$)/;

/** Where paths are resolved from. */
export interface PathBase {
  readonly fs: BoundedFs;
  readonly cwd: string;
}

interface Parent {
  readonly real: string;
  /** The text answer when it names the same directory, else `real`; null until asked for. */
  spelled: string | null;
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
  const parent = base.fs.parents.at(base.fs, path.slice(0, end));
  if (parent === null) {
    // The parent of a working directory never made or gone is known by its text alone.
    if (!CLIMB.test(operand) || !isGone(base)) return path;
    const beyond = operand.replace(CLIMB, "").replace(/^\/+/, "");
    return resolve({ fs: base.fs, cwd: dirname(base.cwd) }, beyond);
  }
  const rest = normalize(path.slice(end));
  // Nothing follows the `..`, so the result must be the directory, never a link to it.
  if (rest === "/") return parent.real;
  // From the working directory never through a link, which the command may take away.
  if (!operand.startsWith("/")) return join(parent.real, rest);
  const lexical = normalize(path.slice(0, end));
  parent.spelled ??= realpathOrNull(base.fs, lexical) === parent.real ? lexical : parent.real;
  return join(parent.spelled, rest);
}

/**
 * Where a command resolves the operands whose turn comes after it changed something.
 * A process stays in its directory whatever happens to the link it came through, so the
 * base is that directory itself. One lookup, and only when one of `later` needs it.
 */
export function physicalBase(
  base: PathBase,
  later: readonly string[],
  needsIt: (operand: string) => boolean = mayBeRerouted,
): PathBase {
  if (!later.some((operand) => !operand.startsWith("/") && needsIt(operand))) return base;
  return { fs: base.fs, cwd: realpathOrNull(base.fs, base.cwd) ?? base.cwd };
}

function isGone({ fs, cwd }: PathBase): boolean {
  return fs.parents.at(fs, `${cwd}/..`) === null;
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

/** A path and the operand it was resolved from. */
interface Named {
  readonly path: string;
  readonly operand: string;
}

/**
 * Whether two operands may name one file. With a `..` only the store could tell,
 * so the same last name is enough: a word may be a whole text, or one of thousands.
 */
export function mayBeSameFile(one: Named, other: Named): boolean {
  if (one.path === other.path) return true;
  return (
    basename(one.path) === basename(other.path) &&
    (hasParentStep(one.operand) || hasParentStep(other.operand))
  );
}

/**
 * The directories `..` led to, so `rm x/../*` asks once and not once per operand.
 * `BoundedFs` forgets what a call may have changed; the executor forgets all
 * before each command, since `git` writes on its own.
 */
export class ParentDirectories {
  readonly #found = new Map<string, Parent>();
  readonly #refused = new Set<string>();

  /** After a call that may have taken away a link or a directory on the way. */
  forget(): void {
    this.#found.clear();
    this.#refused.clear();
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
    if (this.#found.size >= REMEMBERED_MAX) this.#found.clear();
    const parent = { real, spelled: real === normalize(path) ? real : null };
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
