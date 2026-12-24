// `cd` is the reason the session owns a working directory: 60 % of the
// corpus's lines carry a `cd X &&` prefix purely because the previous call's
// directory did not survive. It validates before it persists — a session
// must never hold a `cwd` that is not there.
//
// Unlike an operand, `cd link/..` is read as text by default, as Bash keeps
// `$PWD` logical. When no such directory exists, Bash tries the path as the
// kernel reads it, and then `$PWD` is the physical directory. `-P` starts there.

import { normalize, segments } from "../../fs/path.js";
import { type ByteStream, encode } from "../exec/bytes.js";
import { type Command, type CommandContext, fail, result } from "../exec/context.js";
import { isFilesystemError, strerror } from "../exec/errno.js";
import { hasParentStep, resolve, unresolved } from "../exec/operand-path.js";
import { NO_SUCH_FILE, NOT_A_DIRECTORY, namesDirectory } from "./operand.js";

function* output(text: string): ByteStream {
  if (text !== "") yield encode(text);
}

export const cd: Command = (context) => {
  let physical = false;
  let first = 0;
  // The last of `-L` and `-P` counts.
  for (; /^-[LP]+$/.test(context.argv[first] ?? ""); first++) {
    physical = context.argv[first]?.endsWith("P") === true;
  }
  if (context.argv[first] === "--") first++;
  const operands = context.argv.slice(first);
  const operand = operands[0];
  if (operand === undefined) return fail(context, "no target directory", 2);
  if (operands.length > 1) return fail(context, "too many arguments", 2);
  // `cd -` goes to `$OLDPWD` and prints where it landed, as Bash does.
  const back = operand === "-";
  const target = back ? context.oldpwd : operand;
  if (target === undefined) return fail(context, "OLDPWD not set");

  const path =
    (physical ? null : logicalDirectory(context, target)) ??
    (physical || hasParentStep(target) ? physicalDirectory(context, target) : null);
  if (path === null) return fail(context, `${target}: ${refusal(context, target)}`);

  context.chdir(path);
  return result(output(back ? `${path}\n` : ""));
};

/** The target read as text; null unless it, and what each `..` leaves, is a directory. */
function logicalDirectory(context: CommandContext, target: string): string | null {
  const parts = target.startsWith("/") ? [] : segments(context.cwd);
  // The working directory is known to be one, and so is any parent of a directory.
  let unchecked = false;
  for (const part of target.split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== "..") {
      parts.push(part);
      unchecked = true;
      continue;
    }
    if (unchecked && !namesDirectory(context.fs, `/${parts.join("/")}`)) return null;
    unchecked = false;
    parts.pop();
  }
  const path = normalize(parts.join("/"));
  return namesDirectory(context.fs, path) ? path : null;
}

function physicalDirectory(context: CommandContext, target: string): string | null {
  const path = resolve(context, target);
  return namesDirectory(context.fs, path) ? context.fs.realpath(path) : null;
}

function refusal(context: CommandContext, target: string): string {
  const path = unresolved(context.cwd, target);
  try {
    // A path through a file throws here; a missing last component does not.
    context.fs.realpath(path);
    return context.fs.statTarget(path) === null ? NO_SUCH_FILE : NOT_A_DIRECTORY;
  } catch (error) {
    if (!isFilesystemError(error)) throw error;
    return strerror(error);
  }
}
