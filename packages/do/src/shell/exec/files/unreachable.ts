// A path for an operand that leads nowhere: `missing/../f`, `file/../f`, or anything
// relative in a directory that is gone. It cannot be spelled as a canonical path that
// fails, and as text it would name a file that exists. No stored name holds a NUL.

import { filesystemError } from "../../../fs/errors.js";

const PREFIX = "/\0";

export function unreachable(code: string, operand: string): string {
  return `${PREFIX}${code}/${operand.replaceAll("/", "\0")}`;
}

/** The error code of an unreachable path, also after a name was joined to it; null for a real one. */
export function unreachableCode(path: string): string | null {
  return path.startsWith(PREFIX) ? (path.slice(PREFIX.length).split("/", 1)[0] ?? "ENOENT") : null;
}

const MEANING: Readonly<Record<string, string>> = {
  ENOTDIR: "not a directory",
  EISDIR: "is a directory",
  ELOOP: "too many symbolic links",
};

export function refuseUnreachable(path: string): void {
  const code = unreachableCode(path);
  if (code === null) return;
  const operand = path.slice(PREFIX.length + code.length + 1).replaceAll("\0", "/");
  throw filesystemError(code, MEANING[code] ?? "no such file or directory", operand);
}
