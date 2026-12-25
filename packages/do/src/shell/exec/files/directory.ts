// The directory a shell is in, and what an operand names from there.
//
// A process keeps a directory, not a path: when the link it came through is replaced, or
// a parent is renamed, `f` is still the same file. So the shell keeps the inode, looks its
// path up when a run first needs it, and again after every removal or rename.

import { hasErrorCode } from "../../../fs/errors.js";
import { dirname, join, normalize } from "../../../fs/path.js";
import type { DirectoryLocation } from "../../../fs/types.js";
import type { BoundedFs } from "./bounded.js";
import type { Residence } from "./residences.js";
import { unreachable, unreachableCode } from "./unreachable.js";

/** What names a directory for its whole life: itself, and the one above it. */
export interface DirectoryIdentity {
  readonly inode: number;
  readonly parent: number;
}

export class WorkingDirectory {
  #identity: DirectoryIdentity | null;
  #entered = false;
  #residence: Residence | null = null;
  /** Its real path when this run first looked it up. */
  #way = "";

  constructor(
    /** `$PWD`. */
    readonly logical: string,
    identity: DirectoryIdentity | null = null,
  ) {
    this.#identity = identity;
  }

  static at(logical: string, found: DirectoryLocation, fs: BoundedFs): WorkingDirectory {
    const directory = new WorkingDirectory(logical, found);
    directory.#enter(found, fs);
    return directory;
  }

  /** Null for one no run has looked up yet, for one that never was there, and for `/`. */
  identity(): DirectoryIdentity | null {
    if (this.#identity === null) return null;
    const { inode, parent } = this.#identity;
    return { inode, parent: this.#residence?.parent ?? parent };
  }

  /** Whether the run left its text leading elsewhere. Asks the store only when that may be. */
  hasStrayed(fs: BoundedFs): boolean {
    const residence = this.#residence;
    if (residence === null) return false;
    const isWhereItWas = residence.state === "current" && residence.path === this.#way;
    // By a path without links it is reached as long as it stays where it was.
    if (isWhereItWas && (this.#way === this.logical || !fs.hasReplaced)) return false;
    return fs.leadsTo(this.logical) !== residence.inode;
  }

  /** Its real path now, or null when it was removed. One that never existed stays text. */
  path(fs: BoundedFs): string | null {
    // The root neither moves nor goes away.
    if (this.logical === "/") return "/";
    const known = this.#identity;
    if (!this.#entered) {
      const found =
        known === null ? fs.directory(this.logical) : fs.directory(known.inode, this.logical);
      if (found !== null) this.#enter(found, fs);
      this.#entered = true;
      return found?.path ?? (known === null ? this.logical : null);
    }
    if (this.#residence === null) return known === null ? this.logical : null;
    return fs.residences.path(this.#residence, (inode, near) => fs.directory(inode, near));
  }

  /** The real path `levels` above. A removed directory still knows the one it was in. */
  above(fs: BoundedFs, levels: number): string | null {
    let path = this.path(fs);
    let left = levels;
    const identity = this.identity();
    if (path === null && left > 0 && identity !== null) {
      path = fs.directory(identity.parent, dirname(this.logical))?.path ?? null;
      left--;
    }
    for (; path !== null && left > 0; left--) path = dirname(path);
    return path;
  }

  #enter(found: DirectoryLocation, fs: BoundedFs): void {
    this.#identity = { inode: found.inode, parent: found.parent };
    this.#entered = true;
    this.#residence = fs.residences.enter(found);
    this.#way = found.path;
  }
}

/** Whether naming the operand's path takes a lookup of its own. */
export function climbsBehindName(operand: string): boolean {
  return /(?:^|\/)(?!\.{0,2}(?:\/|$))[^/]+(?:\/.*)?\/\.\.(?:\/|$)/s.test(operand);
}

/** Where operands are resolved: a `CommandContext`, or an expansion. */
export interface Place {
  readonly fs: BoundedFs;
  readonly directory: WorkingDirectory;
}

/** Whether the spelling asks for a directory: `f/` and `f/.` are not `f`. */
export function asksForDirectory(operand: string): boolean {
  return /\/\.?$/.test(operand);
}

/** The path an operand names now, canonical, with only its own links left to follow. */
export function resolve(place: Place, operand: string): string {
  const path = resolveName(place, operand);
  if (!asksForDirectory(operand) || path === "/" || unreachableCode(path) !== null) return path;
  try {
    const target = place.fs.statTarget(path);
    return target === null || target.type === "dir" ? path : unreachable("ENOTDIR", operand);
  } catch (error) {
    if (hasErrorCode(error, "ELOOP")) return unreachable("ELOOP", operand);
    throw error;
  }
}

/**
 * As `resolve`, for a caller that looks at the ending itself, or makes the name.
 * A `..` behind a name leaves the directory that name leads to, so it takes a lookup.
 */
export function resolveName(place: Place, operand: string): string {
  if (operand === "") return unreachable("ENOENT", operand);
  const { fs, directory } = place;
  const names = operand.split("/").filter((name) => name !== "" && name !== ".");
  const absolute = operand.startsWith("/");
  let climbs = 0;
  while (names[climbs] === "..") climbs++;
  const last = names.lastIndexOf("..") + 1;

  let base = absolute ? "/" : directory.above(fs, climbs);
  if (base === null) return unreachable("ENOENT", operand);
  if (last > climbs) {
    try {
      base = fs.climb(`${base === "/" ? "" : base}/${names.slice(climbs, last).join("/")}`);
    } catch (error) {
      const code = ["ENOENT", "ENOTDIR", "ELOOP"].find((code) => hasErrorCode(error, code));
      if (code === undefined) throw error;
      return unreachable(code, operand);
    }
  }
  return normalize(join(base, names.slice(last).join("/")));
}

/** The working directory's real path. */
export function here(place: Place): string {
  return resolveName(place, ".");
}

/** As `resolve`, for open(2) to write: behind a slash or `.` there is no file. */
export function resolveOutput(place: Place, operand: string): string {
  const path = resolveName(place, operand);
  if (!asksForDirectory(operand) || unreachableCode(path) !== null) return path;
  if (operand.endsWith("/")) return unreachable("EISDIR", operand);
  const target = place.fs.statTarget(path);
  if (target === null) return unreachable("ENOENT", operand);
  return target.type === "dir" ? path : unreachable("ENOTDIR", operand);
}
