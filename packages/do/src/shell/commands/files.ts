// `cp`, `mv`, `rm`, `mkdir`, `touch`.
//
// All five go through the bulk primitives, so a recursive removal is a range
// delete and costs what removing one file costs — the §7 target that makes
// `rm -rf` on a 5,000-file tree O(1) rather than O(files).

import { basename, dirname, join } from "../../fs/path.js";
import type { CopyEntry, Stat } from "../../fs/types.js";
import type { ByteStream } from "../exec/bytes.js";
import { type Command, type CommandContext, fail, result } from "../exec/context.js";
import { hasParentStep, mayBeRerouted, resolve, resolveAgain } from "../exec/operand-path.js";
import { isFilesystemError } from "../exec/redirections.js";
import { parseFlags, UsageError } from "./flags.js";
import {
  entryAt,
  IS_A_DIRECTORY,
  NO_SUCH_FILE,
  namesDirectory,
  namesItself,
  refusal,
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
    const paths = operands.map((operand) => resolve(context, operand));
    const destination = paths.pop();
    if (destination === undefined || paths.length === 0) {
      return fail(context, "usage: cp [-r] SOURCE... DEST", 2);
    }

    // For `cp -r from/. to` a look at `to` itself tells whether it is a link, at no extra cost.
    const itself = recursive && operands.slice(0, -1).some(namesItself);
    const found = itself ? entryAt(context.fs, destination) : NO_SUCH_FILE;
    const plain = typeof found !== "string" && found.type === "dir";
    const intoDirectory = plain || namesDirectory(context.fs, destination);
    let contentsTo = plain ? destination : null;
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
    let rerouted = false;
    for (const [index, path] of paths.entries()) {
      const operand = operands[index] ?? "";
      const source =
        rerouted && mayBeRerouted(operand) ? resolveAgain(context, operand, path) : path;
      const stat = entryAt(context.fs, source);
      if (typeof stat === "string") {
        context.warn(`cannot stat '${operand}': ${stat}`);
        status = 1;
        continue;
      }
      if (missingParent !== null) {
        context.warn(`'${operand}' -> '${destinationOperand}': ${missingParent}`);
        status = 1;
        continue;
      }
      // `cp -r from/. to` and `from/..` copy what the directory holds, not the directory.
      const contents = recursive && intoDirectory && stat.type === "dir" && namesItself(operand);
      if (contents) contentsTo ??= context.fs.realpath(destination);
      const target =
        contents && contentsTo !== null
          ? contentsTo
          : intoDirectory
            ? join(destination, basename(source))
            : destination;

      // A copied link or directory may be on the way to a later `..`.
      rerouted ||= stat.type !== "file";
      if (stat.type !== "dir") {
        copyEntries(context, [{ source, destination: target }]);
        continue;
      }

      if (!recursive) {
        context.warn(`-r not specified; omitting directory '${operand}'`);
        status = 1;
        continue;
      }
      // Also refuses a copy into itself before anything is copied.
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
    const batch = context.fs.copyFiles(remaining, { budget: context.fs.readBudget });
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
  const paths = operands.map((operand) => resolve(context, operand));
  const destination = paths.pop();
  if (destination === undefined || paths.length === 0) {
    return fail(context, "usage: mv SOURCE... DEST", 2);
  }
  const intoDirectory = namesDirectory(context.fs, destination);
  if (paths.length > 1 && !intoDirectory) {
    return fail(context, `target '${operands[paths.length] ?? ""}' is not a directory`, 2);
  }
  for (const [index, path] of paths.entries()) {
    const operand = operands[index] ?? "";
    // What moved before, or the link it replaced, may be on the way to a later `..`.
    const source =
      index > 0 && mayBeRerouted(operand) ? resolveAgain(context, operand, path) : path;
    const stat = entryAt(context.fs, source);
    if (typeof stat === "string") {
      return fail(context, `cannot stat '${operand}': ${stat}`);
    }
    if (namesItself(operand)) {
      const shown = `'${operand}' to '${operands[paths.length] ?? ""}'`;
      return fail(context, `cannot move ${shown}: Device or resource busy`);
    }
    context.fs.rename(source, intoDirectory ? join(destination, basename(source)) : destination);
  }
  return result(nothing());
};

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

    // Every operand is looked at first: nothing is removed when one cannot be.
    const entries: Array<{ operand: string; path: string; type: Stat["type"] }> = [];
    for (const operand of parsed.operands) {
      const path = resolve(context, operand);
      const found = removable(context, path, recursive);
      if (found === NO_SUCH_FILE && force) continue;
      if (typeof found === "string") {
        return fail(context, `cannot remove '${operand}': ${found}`);
      }
      if (namesItself(operand)) {
        const refused = "refusing to remove '.' or '..' directory";
        return fail(context, `${refused}: skipping '${operand}'`);
      }
      entries.push({ operand, path, type: found.type });
    }

    let status = 0;
    let paths: string[] = [];
    let rerouting = false;
    let removed = false;
    for (const { operand, path, type } of entries) {
      let target = path;
      // Removing a link or a directory may change where a later `..` leads, so that
      // one waits for it; everything else is removed in one call.
      if (rerouting && mayBeRerouted(operand)) {
        context.fs.removeFiles(paths, { recursive, force });
        paths = [];
        rerouting = false;
        removed = true;
      }
      if (removed && mayBeRerouted(operand)) {
        target = resolveAgain(context, operand, path);
        const found = removable(context, target, recursive);
        if (found === NO_SUCH_FILE && force) continue;
        if (typeof found === "string") {
          context.warn(`cannot remove '${operand}': ${found}`);
          status = 1;
          continue;
        }
      }
      paths.push(target);
      rerouting ||= type !== "file";
    }

    // A range delete: one call, whatever the subtree holds.
    if (paths.length > 0) context.fs.removeFiles(paths, { recursive, force });
    return result(nothing(), status);
  } catch (error) {
    if (error instanceof UsageError) return fail(context, error.message, 2);
    throw error;
  }
};

/** The entry `rm` would remove, or why it cannot. */
function removable(context: CommandContext, path: string, recursive: boolean): Stat | string {
  const found = entryAt(context.fs, path);
  return typeof found !== "string" && found.type === "dir" && !recursive ? IS_A_DIRECTORY : found;
}

export const mkdir: Command = (context) => {
  try {
    const parsed = parseFlags(context.argv, {
      boolean: new Set(["-p", "--parents"]),
      valued: new Set(),
    });
    const parents = parsed.flags.some((flag) => flag.name === "-p" || flag.name === "--parents");
    if (parsed.operands.length === 0) return fail(context, "missing operand", 2);

    // As the host: an operand that cannot be made is reported, the rest are made.
    let status = 0;
    let paths: string[] = [];
    for (const operand of parsed.operands) {
      let path = resolve(context, operand);
      // An earlier operand may be the directory this one's `..` leaves.
      if (paths.length > 0 && hasParentStep(path)) {
        context.fs.makeDirectories(paths);
        paths = [];
        path = resolve(context, operand);
      }
      if (parents && hasParentStep(path)) {
        makeSteps(context, operand);
        path = resolve(context, operand);
      }
      const exists = !parents && typeof entryAt(context.fs, path) !== "string";
      const reason = refusal(context.fs, path) ?? (exists ? "File exists" : null);
      if (reason !== null) {
        context.warn(`cannot create directory '${path}': ${reason}`);
        status = 1;
        continue;
      }
      paths.push(path);
    }
    if (paths.length > 0) context.fs.makeDirectories(paths);
    return result(nothing(), status);
  } catch (error) {
    if (error instanceof UsageError) return fail(context, error.message, 2);
    throw error;
  }
};

/**
 * `-p` makes each directory before a `..` leaves it, so `new/../other` makes both.
 * Where one cannot be made the `..` stays refused, and the caller reports it.
 */
function makeSteps(context: CommandContext, operand: string): void {
  for (const step of operand.matchAll(/\/\.\.(?=\/|$)/g)) {
    const path = resolve(context, operand.slice(0, step.index));
    if (namesDirectory(context.fs, path)) continue;
    try {
      context.fs.makeDirectories([path]);
    } catch (error) {
      if (!isFilesystemError(error)) throw error;
      return;
    }
  }
}

export const touch: Command = (context) => {
  try {
    const parsed = parseFlags(context.argv, { boolean: new Set(), valued: new Set() });
    if (parsed.operands.length === 0) return fail(context, "missing file operand", 2);
    let status = 0;
    const paths: string[] = [];
    for (const operand of parsed.operands) {
      const path = resolve(context, operand);
      const reason = refusal(context.fs, path);
      if (reason === null) {
        paths.push(path);
        continue;
      }
      context.warn(`cannot touch '${operand}': ${reason}`);
      status = 1;
    }
    if (paths.length > 0) context.fs.touchFiles(paths);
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
