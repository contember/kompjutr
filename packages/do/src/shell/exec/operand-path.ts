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
  const { parents } = base.fs;
  const path = parents.fromHeld(base.cwd, operand) ?? unresolved(base.cwd, operand);
  const end = parentStepEnd(path);
  if (end === -1) return normalize(path);
  const parent = mayBeRerouted(operand)
    ? parents.at(base.fs, path.slice(0, end))
    : parents.above(base, path.slice(0, end));
  if (parent === null) {
    const outside = parents.fromAssumed(base, operand);
    return outside === null ? path : resolve({ fs: base.fs, cwd: "/" }, outside);
  }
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
 * Fixes the working directory a command started in, before it moves or removes the
 * link that directory was entered through. Free unless one of the operands, which are
 * those it resolves after its first change, leaves that directory by a `..`.
 */
export function holdWorkingDirectory(base: PathBase, operands: readonly string[]): void {
  const relative = operands.filter((path) => !path.startsWith("/") && hasParentStep(path));
  if (relative.some((path) => CLIMB.test(path))) base.fs.parents.hold(base);
  if (relative.some((path) => !CLIMB.test(path))) base.fs.parents.holdItself(base);
}

/** Counts, for a whole run, the calls that may change where a `..` leads. */
export interface Changes {
  readonly changes: number;
}

/**
 * What one command knows of the directories its `..` lead to, so `rm x/../*` asks once
 * and not once per operand. Answers are dropped when anything in the run changed the
 * tree; the working directory is kept, as a process keeps it.
 */
export class ParentDirectories {
  readonly #found = new Map<string, Parent>();
  /** Climbs from the working directory; the same text may lead elsewhere from `/` by now. */
  readonly #above = new Map<string, Parent>();
  readonly #refused = new Set<string>();
  #held: { readonly cwd: string; readonly parent: string; readonly assumed: boolean } | null = null;
  #gone: string | null = null;
  #itself: { readonly cwd: string; readonly real: string | null } | null = null;
  #seen: number;
  #changed = false;

  constructor(
    private readonly run: Changes,
    /** The working directory when no `cd` ever checked it: it may not exist. */
    private readonly assumed: string | null,
  ) {
    this.#seen = run.changes;
  }

  /** For a command this one starts, which gets its working directory as a child process does. */
  inherit(): ParentDirectories {
    const child = new ParentDirectories(this.run, this.assumed);
    child.#held = this.#held;
    child.#gone = this.#gone;
    child.#itself = this.#itself;
    child.#changed = true;
    return child;
  }

  #sync(): void {
    if (this.#seen === this.run.changes) return;
    this.#seen = this.run.changes;
    this.#changed = true;
    this.#found.clear();
    this.#above.clear();
    this.#refused.clear();
  }

  /** The directory `path`, whose last component is `..`, names; null when refused. */
  at(fs: BoundedFs, path: string): Parent | null {
    this.#sync();
    const known = this.#found.get(path);
    if (known !== undefined) return known;
    if (this.#refused.has(path)) return null;
    const real = realpathOrNull(fs, path);
    if (real === null) {
      if (this.#refused.size >= REMEMBERED_MAX) this.#refused.clear();
      this.#refused.add(path);
      return null;
    }
    return this.#remember(this.#found, fs, path, real);
  }

  /** The same for a path that only climbs from the working directory. */
  above(base: PathBase, path: string): Parent | null {
    this.#sync();
    const parent = this.hold(base);
    if (parent === null) return null;
    const known = this.#above.get(path);
    if (known !== undefined) return known;
    // The first `..` leads from the working directory, here any name, to that parent.
    const real = normalize(`${parent}/-/${path.slice(base.cwd.length)}`);
    return this.#remember(this.#above, base.fs, path, real);
  }

  /** The physical parent of the working directory, or null when that directory is gone. */
  hold({ fs, cwd }: PathBase): string | null {
    if (this.#held?.cwd === cwd) return this.#held.parent;
    if (this.#gone === cwd) return null;
    const real = realpathOrNull(fs, `${cwd}/..`);
    if (real === null && cwd !== this.assumed) {
      this.#gone = cwd;
      return null;
    }
    const parent = real ?? dirname(cwd);
    this.#held = { cwd, parent, assumed: real === null };
    return parent;
  }

  holdItself({ fs, cwd }: PathBase): void {
    if (this.#itself?.cwd !== cwd) this.#itself = { cwd, real: realpathOrNull(fs, cwd) };
  }

  /** The operand from where the command started, once the way there may have changed. */
  fromHeld(cwd: string, operand: string): string | null {
    this.#sync();
    if (!this.#changed || operand.startsWith("/") || !mayBeRerouted(operand)) return null;
    if (CLIMB.test(operand)) return this.#climbed(cwd, operand);
    const real = this.#itself?.cwd === cwd ? this.#itself.real : null;
    return real === null ? null : `${real}/${operand}`;
  }

  /** A refused operand that leaves a working directory which was never made. */
  fromAssumed(base: PathBase, operand: string): string | null {
    if (base.cwd !== this.assumed || !CLIMB.test(operand)) return null;
    this.hold(base);
    return this.#held?.assumed === true ? this.#climbed(base.cwd, operand) : null;
  }

  #climbed(cwd: string, operand: string): string | null {
    if (this.#held?.cwd !== cwd) return null;
    return `${this.#held.parent}/${operand.replace(CLIMB, "")}`;
  }

  #remember(known: Map<string, Parent>, fs: BoundedFs, path: string, real: string): Parent {
    const lexical = normalize(path);
    // A link in the text may have been replaced since, so only the real path is safe then.
    const same = real === lexical || (!this.#changed && realpathOrNull(fs, lexical) === real);
    const parent = { real, spelled: same ? lexical : real };
    if (known.size >= REMEMBERED_MAX) known.clear();
    known.set(path, parent);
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
