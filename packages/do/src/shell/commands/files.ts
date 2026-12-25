// `cp`, `mv`, `rm`, `mkdir`, `touch`.
//
// All five go through the bulk primitives, so a recursive removal is a range
// delete and costs what removing one file costs — the §7 target that makes
// `rm -rf` on a 5,000-file tree O(1) rather than O(files).

import { basename, dirname, join } from "../../fs/path.js";
import type { CopyEntry } from "../../fs/types.js";
import type { ByteStream } from "../exec/bytes.js";
import {
  type BoundedFs,
  type Command,
  type CommandContext,
  fail,
  result,
} from "../exec/context.js";
import { resolve } from "../exec/execute.js";
import { isFilesystemError } from "../exec/redirections.js";
import { parseFlags, UsageError } from "./flags.js";
import { quote } from "./links/output.js";
import {
  IS_A_DIRECTORY,
  NO_SUCH_FILE,
  NOT_A_DIRECTORY,
  namesDirectory,
  type Opened,
  openForRead,
} from "./operand.js";

function* nothing(): ByteStream {
  // These commands are silent on success, like their originals.
}

export const cp: Command = (context) => {
  try {
    const parsed = parseFlags(context.argv, {
      boolean: new Set(["-r", "-R", "--recursive"]),
      valued: new Set(),
    });
    const recursive = parsed.flags.some(
      (flag) => flag.name === "-r" || flag.name === "-R" || flag.name === "--recursive",
    );
    const operands = parsed.operands;
    const paths = operands.map((operand) => resolve(context.cwd, operand));
    const destination = paths.pop();
    if (destination === undefined || paths.length === 0) {
      return fail(context, "usage: cp [-r] SOURCE... DEST", 2);
    }

    const intoDirectory = namesDirectory(context.fs, destination);
    const destinationOperand = operands[paths.length] ?? "";
    if (paths.length > 1 && !intoDirectory) {
      return fail(context, `target '${destinationOperand}' is not a directory`, 2);
    }
    // A new file needs an existing directory to land in; the copy never creates one.
    const parent = intoDirectory ? null : context.fs.statTarget(dirname(destination));
    const missingParent =
      intoDirectory || parent?.type === "dir"
        ? null
        : parent === null
          ? "No such file or directory (os error 2)"
          : "Not a directory (os error 20)";

    // As GNU cp: a source that cannot be copied is reported and skipped, the
    // rest are copied, and the exit status is 1.
    let status = 0;
    for (const [index, source] of paths.entries()) {
      const operand = operands[index] ?? "";
      const stat = context.fs.stat(source);
      if (stat === null) {
        context.warn(`cannot stat '${operand}': No such file or directory`);
        status = 1;
        continue;
      }
      if (missingParent !== null) {
        context.warn(`'${operand}' -> '${destinationOperand}': ${missingParent}`);
        status = 1;
        continue;
      }
      const target = intoDirectory ? join(destination, basename(source)) : destination;

      if (stat.type !== "dir") {
        copyEntries(context, [{ source, destination: target }]);
        continue;
      }

      if (!recursive) {
        context.warn(`-r not specified; omitting directory '${operand}'`);
        status = 1;
        continue;
      }
      copyEntries(context, [{ source, destination: target }]);
      copySubtree(context, source, target);
    }

    return result(nothing(), status);
  } catch (error) {
    if (error instanceof UsageError) return fail(context, error.message, 2);
    throw error;
  }
};

function copyEntries(context: CommandContext, entries: readonly CopyEntry[]): void {
  let remaining = entries;
  while (remaining.length > 0) {
    const batch = context.fs.copyFiles(remaining, {
      budget: context.fs.readBudget,
      inPlace: true,
    });
    if (batch.copied === 0) throw new Error("copyFiles made no progress");
    remaining = batch.remaining;
  }
}

function copySubtree(context: CommandContext, source: string, target: string): void {
  let after: string | undefined;
  let root: string | undefined;
  for (;;) {
    const page = context.fs.scan(
      source,
      after === undefined ? { limit: 1_000 } : { after, limit: 1_000 },
    );
    const first = page[0];
    if (first === undefined) return;
    // The scan names entries by their real path, which differs below a linked directory.
    root ??= first.path.startsWith(`${source}/`) ? source : context.fs.realpath(source);
    const skipped = root === "/" ? 0 : root.length;

    copyEntries(
      context,
      page.map((entry) => ({
        source: entry.path,
        destination: `${target}${entry.path.slice(skipped)}`,
      })),
    );

    if (page.length < 1_000) return;
    after = page[page.length - 1]?.path;
    if (after === undefined) return;
  }
}

export const mv: Command = (context) => {
  const operands = context.argv;
  const paths = operands.map((operand) => resolve(context.cwd, operand));
  const destination = paths.pop();
  if (destination === undefined || paths.length === 0) {
    return fail(context, "usage: mv SOURCE... DEST", 2);
  }
  const intoDirectory = namesDirectory(context.fs, destination);
  if (paths.length > 1 && !intoDirectory) {
    return fail(context, `target '${operands[paths.length] ?? ""}' is not a directory`, 2);
  }
  for (const [index, source] of paths.entries()) {
    if (context.fs.stat(source) === null) {
      return fail(context, `cannot stat '${operands[index] ?? ""}': No such file or directory`);
    }
    context.fs.rename(source, intoDirectory ? join(destination, basename(source)) : destination);
  }
  return result(nothing());
};

const NOTHING_THERE: Opened = { kind: "unreadable", reason: NO_SUCH_FILE };

/** What `-f` passes over in silence: nothing there, or a file where a directory should be. */
function isAbsent(opened: Opened): boolean {
  return opened.kind === "file" || (opened.kind === "unreadable" && opened.reason === NO_SUCH_FILE);
}

/** False for a root, a mount and a read-only entry. A rename onto itself changes nothing. */
function movable(fs: BoundedFs, path: string): boolean {
  try {
    fs.rename(path, path);
    return true;
  } catch (error) {
    if (isFilesystemError(error)) return false;
    throw error;
  }
}

export const rm: Command = (context) => {
  try {
    const parsed = parseFlags(context.argv, {
      boolean: new Set(["-r", "-R", "-f", "--recursive", "--force"]),
      valued: new Set(),
    });
    const flags = new Set(parsed.flags.map((flag) => flag.name));
    const recursive = flags.has("-r") || flags.has("-R") || flags.has("--recursive");
    const force = flags.has("-f") || flags.has("--force");

    if (parsed.operands.length === 0) {
      return force ? result(nothing()) : fail(context, "missing operand", 2);
    }

    const paths: string[] = [];
    const refused: string[] = [];
    let status = 0;
    for (const operand of parsed.operands) {
      const path = resolve(context.cwd, operand);
      const stat = context.fs.stat(path);
      if (stat === null) {
        if (force) continue;
        return fail(context, `cannot remove '${operand}': No such file or directory`);
      }
      if (stat.type === "dir" && !recursive) {
        return fail(context, `cannot remove '${operand}': Is a directory`);
      }
      const dots = /^((?:.*\/)?)\.\.?\/*$/s.exec(operand);
      if (dots === null && operand !== "") {
        paths.push(path);
        continue;
      }
      refused.push(path);
      // `x/.` and `x/..` name a directory, and exist, only when `x` is one.
      const before =
        dots === null
          ? NOTHING_THERE
          : openForRead(context.fs, resolve(context.cwd, dots[1] ?? ""));
      if (force && isAbsent(before)) continue;
      const shown = quote(operand.replace(/\/+$/, "/"));
      if (before.kind === "directory" && recursive) {
        context.warn(`refusing to remove '.' or '..' directory: skipping ${shown}`);
      } else {
        const reason =
          before.kind === "directory"
            ? IS_A_DIRECTORY
            : before.kind === "file"
              ? NOT_A_DIRECTORY
              : before.reason;
        context.warn(`cannot remove ${shown}: ${reason}`);
      }
      status = 1;
    }

    // One operand that cannot be removed stops the removal of all, a refused one included.
    const held =
      paths.length === 0 ? undefined : refused.find((path) => !movable(context.fs, path));
    if (held !== undefined) {
      return fail(context, `cannot remove ${quote(held)}: Device or resource busy`);
    }
    // A range delete: one call, whatever the subtree holds.
    if (paths.length > 0) context.fs.removeFiles(paths, { recursive, force });
    return result(nothing(), status);
  } catch (error) {
    if (error instanceof UsageError) return fail(context, error.message, 2);
    throw error;
  }
};

export const mkdir: Command = (context) => {
  try {
    const parsed = parseFlags(context.argv, {
      boolean: new Set(["-p", "--parents"]),
      valued: new Set(),
    });
    const parents = parsed.flags.some((flag) => flag.name === "-p" || flag.name === "--parents");
    if (parsed.operands.length === 0) return fail(context, "missing operand", 2);

    const paths = parsed.operands.map((operand) => resolve(context.cwd, operand));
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

export const touch: Command = (context) => {
  try {
    const parsed = parseFlags(context.argv, { boolean: new Set(), valued: new Set() });
    if (parsed.operands.length === 0) return fail(context, "missing file operand", 2);
    context.fs.touchFiles(parsed.operands.map((operand) => resolve(context.cwd, operand)));
    return result(nothing());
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
