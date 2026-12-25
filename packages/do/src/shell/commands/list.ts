// `ls` and `stat`. Long/recursive listings stream keyset pages; bare `ls`
// keeps the cheaper direct-directory shape.

import { basename, comparePaths, normalize } from "../../fs/path.js";
import type { ListCursor, Stat } from "../../fs/types.js";
import { type ByteStream, concat, encode } from "../exec/bytes.js";
import { type Command, type CommandContext, DEV_NULL, fail } from "../exec/context.js";
import { displayUnder } from "../exec/display.js";
import { asksForDirectory, resolve, resolveName } from "../exec/files/directory.js";
import { parseFlags, UsageError } from "./flags.js";
import { NOT_A_DIRECTORY, openForRead } from "./operand.js";

export const ls: Command = (context) => {
  try {
    const parsed = parseFlags(context.argv, {
      boolean: new Set(["-l", "-a", "-A", "-1", "-R", "-d", "-h"]),
      valued: new Set(),
    });
    const flags = new Set(parsed.flags.map((flag) => flag.name));
    // `-h` only changes how `-l` prints a size.
    const long: Long = flags.has("-l") ? { human: flags.has("-h") } : null;
    const all = flags.has("-a") || flags.has("-A");
    const recursive = flags.has("-R");
    const operands = parsed.operands.length === 0 ? ["."] : parsed.operands;

    let status = 0;
    const stream = (function* (): ByteStream {
      // GNU ls reports missing operands, then lists files, then directories,
      // each group in name order, every result under the operand as typed.
      const files: Array<{ operand: string; stat: Stat }> = [];
      const directories: Array<{ operand: string; path: string }> = [];
      for (const operand of operands) {
        let path = resolveName(context, operand);
        let stat = context.fs.stat(path);
        // A trailing slash asks for the directory a link names; without one, `-l` and `-d`
        // show the link itself.
        const asDirectory = asksForDirectory(operand);
        if (asDirectory && stat?.type === "file") {
          context.warn(`cannot access '${operand}': ${NOT_A_DIRECTORY}`);
          status = 2;
          continue;
        }
        if (stat?.type === "symlink" && (asDirectory || (long === null && !flags.has("-d")))) {
          const opened = openForRead(context.fs, path);
          if (opened.kind === "directory") {
            stat = opened.stat;
            // The recursive listing names its groups relative to the real directory.
            if (recursive) path = context.fs.realpath(path);
          } else if (asDirectory) {
            const reason = opened.kind === "file" ? NOT_A_DIRECTORY : opened.reason;
            context.warn(`cannot access '${operand}': ${reason}`);
            status = 2;
            continue;
          }
        }
        if (stat === null) {
          context.warn(`cannot access '${operand}': No such file or directory`);
          status = 2;
        } else if (stat.type !== "dir" || flags.has("-d")) {
          files.push({ operand, stat });
        } else {
          directories.push({ operand, path });
        }
      }
      files.sort((left, right) => comparePaths(left.operand, right.operand));
      directories.sort((left, right) => comparePaths(left.operand, right.operand));

      for (const file of files) yield row(file.operand, file.stat, long);
      const headed = recursive || operands.length > 1;
      let first = files.length === 0;
      for (const { operand, path } of directories) {
        if (!first) yield encode("\n");
        first = false;
        if (recursive) {
          yield* listRecursive(context, operand, path, { long, all });
          continue;
        }
        if (headed) yield encode(`${operand}:\n`);
        if (long !== null) yield* listLongDirectory(context, path, all, long);
        else yield* listBareDirectory(context, path, all);
      }
    })();

    return { stdout: stream, status: () => status, truncated: () => false };
  } catch (error) {
    if (error instanceof UsageError) return fail(context, error.message, 2);
    throw error;
  }
};

/** Null for a bare listing. */
type Long = { readonly human: boolean } | null;

function* listBareDirectory(context: CommandContext, path: string, all: boolean): ByteStream {
  const entries = context.fs.readdir(path);
  for (const entry of entries) {
    if (!all && entry.name.startsWith(".")) continue;
    yield row(entry.name, null, null);
  }
}

function* listLongDirectory(
  context: CommandContext,
  path: string,
  all: boolean,
  long: NonNullable<Long>,
): ByteStream {
  let after: ListCursor | undefined;
  const limit = listingPageSize(context);
  for (;;) {
    const page = context.fs.listEntries(path, after === undefined ? { limit } : { after, limit });
    for (const item of page.items) {
      const entry = item.entry;
      if (entry === null) continue;
      const name = basename(entry.path);
      if (!all && name.startsWith(".")) continue;
      yield row(name, entry, long);
    }
    if (page.next === null) return;
    after = page.next;
  }
}

function* listRecursive(
  context: CommandContext,
  operand: string,
  root: string,
  options: { long: Long; all: boolean },
): ByteStream {
  let after: ListCursor | undefined;
  let current: string | null = null;
  const limit = listingPageSize(context);
  for (;;) {
    const page = context.fs.listEntries(
      root,
      after === undefined ? { recursive: true, limit } : { recursive: true, after, limit },
    );
    for (const item of page.items) {
      if (!options.all && hiddenBelow(root, item.directory)) continue;
      if (item.directory !== current) {
        if (current !== null) yield encode("\n");
        yield encode(`${displayUnder(operand, root, item.directory)}:\n`);
        current = item.directory;
      }
      const entry = item.entry;
      if (entry === null) continue;
      const name = basename(entry.path);
      if (!options.all && name.startsWith(".")) continue;
      yield row(name, entry, options.long);
    }
    if (page.next === null) return;
    after = page.next;
  }
}

function listingPageSize(context: CommandContext): number {
  return Math.min(1_000, Math.max(1, (context.limitHint ?? 500) * 2));
}

function hiddenBelow(root: string, directory: string): boolean {
  const relative = directory.slice(root === "/" ? 1 : root.length + 1);
  return relative.split("/").some((segment) => segment.startsWith("."));
}

function row(name: string, stat: Stat | null, long: Long): Uint8Array {
  if (long === null || stat === null) return encode(`${name}\n`);
  const kind = stat.type === "dir" ? "d" : stat.type === "symlink" ? "l" : "-";
  const mode = permissions(stat.mode);
  const size = (long.human ? humanSize(stat.size) : String(stat.size)).padStart(8);
  const when = new Date(stat.mtime).toISOString().slice(0, 16).replace("T", " ");
  const target = stat.type === "symlink" && stat.target !== null ? ` -> ${stat.target}` : "";
  return encode(`${kind}${mode} ${size} ${when} ${name}${target}\n`);
}

const UNITS = "KMGTPE";

/**
 * uutils `ls -h`: powers of 1024, rounded up, one decimal below 10 — so
 * 1025 bytes is `1.1K` and 1048575 is `1024K`.
 */
function humanSize(bytes: number): string {
  if (bytes < 1024) return String(bytes);
  let unit = 0;
  let scaled = bytes / 1024;
  while (scaled >= 1024 && unit < UNITS.length - 1) {
    scaled /= 1024;
    unit++;
  }
  const suffix = UNITS.charAt(unit);
  if (scaled < 10) {
    const tenths = Math.ceil(scaled * 10) / 10;
    if (tenths < 10) return `${tenths.toFixed(1)}${suffix}`;
  }
  return `${Math.ceil(scaled)}${suffix}`;
}

function permissions(mode: number): string {
  let out = "";
  for (let shift = 6; shift >= 0; shift -= 3) {
    const bits = (mode >> shift) & 0o7;
    out += bits & 4 ? "r" : "-";
    out += bits & 2 ? "w" : "-";
    out += bits & 1 ? "x" : "-";
  }
  return out;
}

export const stat: Command = (context) => {
  /** Format text, with `--printf` byte escapes as numbers so a byte above 0x7f stays one byte. */
  let format: { parts: ReadonlyArray<string | number>; newline: boolean } | null = null;
  let dereference = false;
  const operands: string[] = [];
  const argv = context.argv;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] ?? "";
    const [name, attached] = arg.startsWith("--") ? arg.split(/=(.*)/s, 2) : [arg, undefined];
    if (name === "-c" || name === "--format" || name === "--printf") {
      const text = attached ?? argv[++index];
      if (text === undefined) return fail(context, `option '${name}' requires a value`, 1);
      format = {
        parts: name === "--printf" ? printfEscapes(text, context.warn) : [text],
        newline: name !== "--printf",
      };
    } else if (arg.startsWith("-c") && arg.length > 2) {
      format = { parts: [arg.slice(2)], newline: true };
    } else if (arg === "-L" || arg === "--dereference") {
      dereference = true;
    } else if (arg !== "-" && arg.startsWith("-")) {
      return fail(context, `option '${arg}' is not supported`, 2);
    } else {
      operands.push(arg);
    }
  }
  if (operands.length === 0) {
    return fail(context, "missing operand\nTry 'stat --help' for more information.", 1);
  }
  const unsupported = format === null ? null : unsupportedDirective(format.parts);
  if (unsupported !== null)
    return fail(context, `the %${unsupported} directive is not supported`, 2);
  let status = 0;
  const stream = (function* (): ByteStream {
    for (const operand of operands) {
      const path = resolve(context, operand);
      const found =
        dereference || asksForDirectory(operand)
          ? context.fs.statTarget(path)
          : context.fs.stat(path);
      if (found === null) {
        context.warn(`cannot stat '${operand}': No such file or directory (os error 2)`);
        status = 1;
        continue;
      }
      if (format !== null) {
        const target = found.type === "symlink" && !dereference ? context.fs.readlink(path) : null;
        const shown = format.parts.map((part) =>
          typeof part === "number"
            ? Uint8Array.of(part)
            : encode(render(part, operand, found, path === DEV_NULL, target)),
        );
        if (format.newline) shown.push(encode("\n"));
        yield concat(shown);
        continue;
      }
      yield encode(
        `  File: ${normalize(path)}\n  Size: ${found.size}\t${found.type}\n` +
          `  Mode: ${(found.mode & 0o7777).toString(8).padStart(4, "0")}\n` +
          `Modify: ${new Date(found.mtime).toISOString()}\n`,
      );
    }
  })();
  return { stdout: stream, status: () => status, truncated: () => false };
};

// `stat -c` directives the filesystem can answer; times other than the
// modification time, owners, and block counts it does not keep.
const DIRECTIVES = new Set(["n", "N", "s", "F", "a", "A", "h", "i", "Y", "y", "%"]);

function unsupportedDirective(parts: ReadonlyArray<string | number>): string | null {
  const format = parts.filter((part) => typeof part === "string").join("");
  for (const match of format.matchAll(/%(.)/gs)) {
    const directive = match[1] ?? "";
    if (!DIRECTIVES.has(directive)) return directive;
  }
  return null;
}

/** One `stat -c` line, as uutils renders it in UTC. */
function render(
  format: string,
  operand: string,
  found: Stat,
  device: boolean,
  target: string | null,
): string {
  const kind = device ? "c" : found.type === "dir" ? "d" : found.type === "symlink" ? "l" : "-";
  return format.replace(/%(.)/gs, (_, directive: string) => {
    switch (directive) {
      case "n":
        return operand;
      case "N":
        return target === null ? `"${operand}"` : `"${operand}" -> "${target}"`;
      case "s":
        return String(found.size);
      case "F":
        if (device) return "character special file";
        if (found.type === "dir") return "directory";
        if (found.type === "symlink") return "symbolic link";
        return found.size === 0 ? "regular empty file" : "regular file";
      case "a":
        return (found.mode & 0o7777).toString(8);
      case "A":
        return `${kind}${permissions(found.mode)}`;
      case "h":
        return String(found.nlink);
      case "i":
        return String(found.ino);
      case "Y":
        return String(Math.floor(found.mtime / 1000));
      case "y":
        return modified(found.mtime);
      default:
        return "%";
    }
  });
}

function modified(mtime: number): string {
  const iso = new Date(mtime).toISOString();
  const millis = iso.slice(20, 23);
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)}.${millis}000000 +0000`;
}

/**
 * `--printf` takes uutils' escapes: `\NNN` and `\xHH` are bytes (octal wraps
 * at 0xff), and the C letters it knows are characters.
 */
function printfEscapes(text: string, warn: (message: string) => void): Array<string | number> {
  const parts: Array<string | number> = [];
  let last = 0;
  for (const match of text.matchAll(/\\([0-7]{1,3}|x[0-9A-Fa-f]{1,2}|.)/gs)) {
    const code = match[1] ?? "";
    parts.push(text.slice(last, match.index));
    last = match.index + match[0].length;
    if (/^[0-7]/.test(code)) parts.push(Number.parseInt(code, 8) & 0xff);
    else if (code.length > 1) parts.push(Number.parseInt(code.slice(1), 16));
    else {
      const known = PRINTF_ESCAPES.get(code);
      if (known === undefined) warn(`warning: unrecognized escape '\\${code}'`);
      parts.push(known ?? code);
    }
  }
  parts.push(text.slice(last));
  return parts;
}

const PRINTF_ESCAPES: ReadonlyMap<string, string> = new Map([
  ["a", "\x07"],
  ["b", "\b"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
  ["\\", "\\"],
  ['"', '"'],
]);

export const listCommands: ReadonlyMap<string, Command> = new Map([
  ["ls", ls],
  ["stat", stat],
]);
