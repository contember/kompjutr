// What `cp`, `mv` and `rm` find under an operand, as the kernel reads its spelling: a
// slash or `.` at the end asks for a directory, and goes through a link to it.

import { basename } from "../../../fs/path.js";
import type { Stat } from "../../../fs/types.js";
import type { CommandContext } from "../../exec/context.js";
import { strerror } from "../../exec/errno.js";
import { type Place, resolveName, WorkingDirectory } from "../../exec/files/directory.js";
import { refuseUnreachable, unreachable, unreachableCode } from "../../exec/files/unreachable.js";
import { isFilesystemError } from "../../exec/redirections.js";
import { NO_SUCH_FILE, NOT_A_DIRECTORY, openForRead } from "../operand.js";

export const BUSY = "Device or resource busy";

type Ending = "name" | "slash" | "dots";

export function endingOf(operand: string): Ending {
  const name = lastName(operand);
  if (name === "." || name === "..") return "dots";
  return name !== "" && operand.endsWith("/") ? "slash" : "name";
}

/** The last component as it is spelled, without the slashes behind it. */
export function lastName(operand: string): string {
  const trimmed = operand.replace(/\/+$/, "");
  return trimmed.slice(trimmed.lastIndexOf("/") + 1);
}

export type Found =
  | { readonly reason: string }
  | {
      readonly reason: null;
      readonly path: string;
      readonly stat: Stat;
      readonly ending: Ending;
      /** The operand's end led through a link; `stat` is the directory it leads to. */
      readonly throughLink: boolean;
    };

/** lstat(2) of an operand. */
export function lookAt(place: Place, operand: string): Found {
  if (operand === "") return { reason: NO_SUCH_FILE };
  const { fs } = place;
  const ending = endingOf(operand);
  const path = resolveName(place, operand);
  try {
    refuseUnreachable(path);
    const stat = fs.stat(path);
    if (stat === null) {
      // It says whether a file stands in the way.
      fs.realpath(path);
      return { reason: NO_SUCH_FILE };
    }
    if (ending === "name" || stat.type === "dir") {
      return { reason: null, path, stat, ending, throughLink: false };
    }
    const target = stat.type === "symlink" ? fs.statTarget(path) : stat;
    if (target === null) return { reason: NO_SUCH_FILE };
    if (target.type !== "dir") return { reason: NOT_A_DIRECTORY };
    return { reason: null, path, stat: target, ending, throughLink: true };
  } catch (error) {
    if (!isFilesystemError(error)) throw error;
    return { reason: strerror(error) };
  }
}

export type Destination =
  /** Opened once, as `cp` and `mv` do, so an earlier source cannot replace it. */
  | { readonly kind: "directory"; readonly directory: WorkingDirectory }
  /** A new name or a file. Behind a slash only a directory can get it. */
  | { readonly kind: "name"; readonly path: string; readonly onlyDirectory: boolean }
  | { readonly kind: "nowhere"; readonly reason: string }
  | { readonly kind: "unusable"; readonly reason: string };

export function destinationOf(context: CommandContext, operand: string): Destination {
  if (operand === "") return { kind: "nowhere", reason: NO_SUCH_FILE };
  const { fs } = context;
  const path = resolveName(context, operand);
  const found = fs.directory(path);
  if (found !== null) {
    return { kind: "directory", directory: WorkingDirectory.at(path, found, fs) };
  }
  const ending = endingOf(operand);
  if (ending === "name" && unreachableCode(path) === null) {
    return { kind: "name", path, onlyDirectory: false };
  }
  const reason = whyNoDirectory(context, operand);
  if (reason !== NO_SUCH_FILE) return { kind: "unusable", reason };
  return ending === "slash" && unreachableCode(path) === null
    ? { kind: "name", path, onlyDirectory: true }
    : { kind: "nowhere", reason };
}

/** What stat(2) says about a path that is no directory. */
export function whyNoDirectory(place: Place, operand: string): string {
  const path = resolveName(place, operand);
  try {
    refuseUnreachable(path);
  } catch (error) {
    if (!isFilesystemError(error)) throw error;
    return strerror(error);
  }
  const opened = openForRead(place.fs, path);
  return opened.kind === "unreadable" ? opened.reason : NOT_A_DIRECTORY;
}

/** The path of `leaf` in a destination, or of the destination itself. */
export function pathIn(context: CommandContext, to: Destination, leaf: string | null): string {
  if (to.kind === "name") return to.path;
  const path = to.kind === "directory" ? to.directory.path(context.fs) : null;
  if (path === null) return unreachable("ENOENT", leaf ?? "");
  if (leaf === null) return path;
  return path === "/" ? `/${leaf}` : `${path}/${leaf}`;
}

/** How a message names `pathIn`. */
export function shownIn(to: Destination, operand: string, leaf: string): string {
  if (to.kind !== "directory") return operand;
  return operand.endsWith("/") ? `${operand}${leaf}` : `${operand}/${leaf}`;
}

/** The name an operand gets in a directory. */
export function leafOf(path: string): string {
  return basename(path);
}
