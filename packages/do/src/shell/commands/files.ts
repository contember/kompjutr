// `cp`, `mv`, `rm`, `mkdir`, `touch`.
//
// All five go through the bulk primitives, so a recursive removal is a range
// delete and costs what removing one file costs — the §7 target that makes
// `rm -rf` on a 5,000-file tree O(1) rather than O(files).

import type { ByteStream } from "../exec/bytes.js";
import {
  type Command,
  type CommandContext,
  type CommandResult,
  fail,
  result,
} from "../exec/context.js";
import { strerror } from "../exec/errno.js";
import { climbsBehindName, resolveName } from "../exec/files/directory.js";
import { unreachable, unreachableCode } from "../exec/files/unreachable.js";
import { isFilesystemError } from "../exec/redirections.js";
import { cp } from "./files/cp.js";
import { mv } from "./files/mv.js";
import { rm } from "./files/rm.js";
import { parseFlags, UsageError } from "./flags.js";
import { quote } from "./links/output.js";

function* nothing(): ByteStream {
  // These commands are silent on success, like their originals.
}

export const mkdir: Command = (context) => {
  try {
    const parsed = parseFlags(context.argv, {
      boolean: new Set(["-p", "--parents"]),
      valued: new Set(),
    });
    const parents = parsed.flags.some((flag) => flag.name === "-p" || flag.name === "--parents");
    if (parsed.operands.length === 0) return fail(context, "missing operand", 2);

    // `q q/../r`: what is behind `..` may be there only after an earlier operand.
    if (parsed.operands.some(climbsBehindName))
      return makeInTurn(context, parsed.operands, parents);

    const paths = parsed.operands.map((operand) => resolveName(context, operand));
    if (!parents) {
      for (const path of paths) {
        if (context.fs.stat(path) !== null) {
          return fail(context, `cannot create directory '${path}': File exists`);
        }
      }
    }
    context.fs.makeDirectories(paths);
    return result(nothing());
  } catch (error) {
    if (error instanceof UsageError) return fail(context, error.message, 2);
    throw error;
  }
};

function makeInTurn(
  context: CommandContext,
  operands: readonly string[],
  parents: boolean,
): CommandResult {
  const { fs } = context;
  let status = 0;
  for (const operand of operands) {
    try {
      if (parents) {
        // Whatever a `..` leaves has to be there before it.
        for (const step of operand.matchAll(/\/\.\.(?=\/|$)/g)) {
          const before = resolveName(context, operand.slice(0, step.index) || "/");
          if (fs.directory(before) === null) fs.makeDirectories([before]);
        }
      } else if (fs.stat(resolveName(context, operand)) !== null) {
        context.warn(`${operand}: File exists`);
        status = 1;
        continue;
      }
      fs.makeDirectories([resolveName(context, operand)]);
    } catch (error) {
      if (!isFilesystemError(error)) throw error;
      context.warn(`${operand}: ${strerror(error)}`);
      status = 1;
    }
  }
  return result(nothing(), status);
}

/** What `touch` changes: a name behind a slash has to be a directory. */
function touched(context: CommandContext, operand: string): string {
  const path = resolveName(context, operand);
  if (!/\/\.?$/.test(operand) || unreachableCode(path) !== null) return path;
  const target = context.fs.statTarget(path);
  if (target === null) return unreachable("ENOENT", operand);
  return target.type === "dir" ? path : unreachable("ENOTDIR", operand);
}

export const touch: Command = (context) => {
  try {
    const parsed = parseFlags(context.argv, { boolean: new Set(), valued: new Set() });
    if (parsed.operands.length === 0) return fail(context, "missing file operand", 2);
    const paths = parsed.operands.map((operand) => touched(context, operand));
    try {
      context.fs.touchFiles(paths);
      return result(nothing());
    } catch (error) {
      if (!isFilesystemError(error)) throw error;
    }
    // Nothing was touched, because one of them cannot be. The rest still can.
    let status = 0;
    for (const [index, path] of paths.entries()) {
      try {
        context.fs.touchFiles([path]);
      } catch (error) {
        if (!isFilesystemError(error)) throw error;
        context.warn(`cannot touch ${quote(parsed.operands[index] ?? "")}: ${strerror(error)}`);
        status = 1;
      }
    }
    return result(nothing(), status);
  } catch (error) {
    if (error instanceof UsageError) return fail(context, error.message, 2);
    throw error;
  }
};

export const fileCommands: ReadonlyMap<string, Command> = new Map([
  ["cp", cp],
  ["mv", mv],
  ["rm", rm],
  ["mkdir", mkdir],
  ["touch", touch],
]);
