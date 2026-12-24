// What a command finds when it opens a path to read it. open(2) follows a
// symlink, so a reader needs its target's size and type: `BoundedFs.stat`
// describes the link itself, whose size is the length of its target's name.

import type { Stat } from "../../fs/types.js";
import type { BoundedFs } from "../exec/context.js";
import { strerror } from "../exec/errno.js";
import { hasParentStep } from "../exec/operand-path.js";
import { isFilesystemError } from "../exec/redirections.js";

export type Opened =
  | { readonly kind: "file"; readonly size: number }
  | { readonly kind: "directory"; readonly stat: Stat }
  /** Missing, a dangling link, or a loop of links; `reason` is the C library's text. */
  | { readonly kind: "unreadable"; readonly reason: string };

export const IS_A_DIRECTORY = "Is a directory";
export const NO_SUCH_FILE = "No such file or directory";
export const NOT_A_DIRECTORY = "Not a directory";

export function openForRead(fs: BoundedFs, path: string): Opened {
  try {
    const stat = fs.statTarget(path);
    if (stat === null) return { kind: "unreadable", reason: NO_SUCH_FILE };
    return stat.type === "dir" ? { kind: "directory", stat } : { kind: "file", size: stat.size };
  } catch (error) {
    if (!isFilesystemError(error)) throw error;
    return { kind: "unreadable", reason: strerror(error) };
  }
}

/** The entry `path` names, a link as itself, or the C library's reason why there is none. */
export function entryAt(fs: BoundedFs, path: string): Stat | string {
  try {
    return fs.stat(path) ?? NO_SUCH_FILE;
  } catch (error) {
    if (!isFilesystemError(error)) throw error;
    return strerror(error);
  }
}

/** Why the kernel refuses the `..` still in a resolved path, or null when it has none. */
export function refusal(fs: BoundedFs, path: string): string | null {
  if (!hasParentStep(path)) return null;
  try {
    fs.realpath(path);
    return null;
  } catch (error) {
    if (!isFilesystemError(error)) throw error;
    return strerror(error);
  }
}

/** Whether a file can go into `path`; a loop of links is no directory. */
export function namesDirectory(fs: BoundedFs, path: string): boolean {
  return openForRead(fs, path).kind === "directory";
}

/** The last name of an operand as typed, trailing slashes aside: `.` and `..` stay visible. */
export function finalComponent(operand: string): string {
  const trimmed = operand.replace(/\/+$/, "");
  return trimmed.slice(trimmed.lastIndexOf("/") + 1);
}

/** Whether an operand names a directory by its own `.` or `..`, which no rename or removal may take. */
export function namesItself(operand: string): boolean {
  const last = finalComponent(operand);
  return last === "." || last === "..";
}
