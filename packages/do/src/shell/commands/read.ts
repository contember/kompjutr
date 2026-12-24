// `cat`, `head`, `tail`, `wc` — 161 corpus invocations between them, and
// almost all of `head`/`tail` were pipeline truncation rather than a file
// read. The ones that do name a file lower to `readRange`, so `head -20` of
// a 40 MB file is one statement over a few kilobytes.

import { hasErrorCode } from "../../fs/errors.js";
import type { Stat } from "../../fs/types.js";
import { type ByteStream, concat, empty, encode, NEWLINE, restoreUnused } from "../exec/bytes.js";
import {
  type Command,
  type CommandContext,
  type CommandResult,
  fail,
  result,
} from "../exec/context.js";
import { resolve } from "../exec/execute.js";
import { allButLastBytes, allButLastLines } from "./all-but.js";
import { type CatArguments, parseCatArguments } from "./cat/options.js";
import { CatRenderer } from "./cat/render.js";
import { SameFileGuard } from "./cat/same-file.js";
import { count, parseFlags, UsageError } from "./flags.js";
import { IS_A_DIRECTORY, NO_SUCH_FILE, openForRead } from "./operand.js";
import { ClapError } from "./uutils/arguments.js";

/** Enough of a file to hold `count` lines, without reading all of it. */
export const LINE_PROBE = 8 * 1024;

export const cat: Command = (context) => {
  let parsed: CatArguments;
  try {
    parsed = parseCatArguments(context.argv);
  } catch (error) {
    if (!(error instanceof ClapError)) throw error;
    context.diagnostic(error.bytes);
    return result(empty(), 1);
  }
  const { render, operands } = parsed;
  const guard = new SameFileGuard(context);
  if (render === null && !operands.includes("-") && !guard.names(operands)) {
    return plainCat(context, operands, guard);
  }

  let failures = 0;
  const renderer = render === null ? null : new CatRenderer(render);
  const stream = (async function* (): ByteStream {
    for (const operand of operands.length === 0 ? ["-"] : operands) {
      if (guard.refusesNamed(operand)) {
        failures++;
        continue;
      }
      for await (const chunk of catSource(context, operand, guard, () => {
        failures++;
      })) {
        const shown = renderer === null ? chunk : renderer.push(chunk);
        if (shown.length > 0) guard.wrote = true;
        if (renderer === null) yield shown;
        else yield* held(context, shown);
      }
    }
    if (renderer !== null) yield* held(context, renderer.finish());
  })();
  return { stdout: stream, status: () => failureStatus(failures), truncated: () => false };
};

/** uutils cat exits with how many inputs failed; the system keeps one byte, so 256 exit 0. */
function failureStatus(failures: number): number {
  return failures % 256;
}

function catSource(
  context: CommandContext,
  operand: string,
  guard: SameFileGuard,
  failed: () => void,
): ByteStream {
  if (operand === "-") return context.stdin ?? empty();
  const path = resolve(context, operand);
  const stat = context.fs.statTarget(path);
  if (stat === null || stat.type === "dir") {
    context.warn(unreadable(operand, stat));
    failed();
    return empty();
  }
  if (guard.refusesInode(operand, stat.ino)) {
    failed();
    return empty();
  }
  return streamFile(context, path, stat.size, "cat file");
}

function* held(context: CommandContext, bytes: Uint8Array): ByteStream {
  if (bytes.length === 0) return;
  const release = context.fs.retained.retain(bytes.length, "cat rendered chunk");
  try {
    yield bytes;
  } finally {
    release();
  }
}

/** uutils cat appends the Rust I/O error's errno to a missing file, not to a directory. */
function unreadable(operand: string, stat: Stat | null): string {
  return stat === null
    ? `${operand}: No such file or directory (os error 2)`
    : `${operand}: Is a directory`;
}

function readBatch(context: CommandContext, paths: readonly string[], guard: SameFileGuard) {
  try {
    return context.fs.readFiles(paths, {
      budget: context.fs.readBudget,
      maxBytes: context.fs.retained.available,
      deferOversized: true,
    });
  } catch (error) {
    // A batch holds neither an output being appended to nor two links to one file,
    // and one operand below a file, or a `..` the kernel refuses, fails all of it.
    const alone =
      (guard.appends && hasErrorCode(error, "EIO")) ||
      hasErrorCode(error, "ENOENT") ||
      hasErrorCode(error, "ENOTDIR");
    if (!alone) throw error;
    return null;
  }
}

function plainCat(
  context: CommandContext,
  operands: readonly string[],
  guard: SameFileGuard,
): CommandResult {
  if (operands.length === 0) {
    return result(context.stdin ?? empty());
  }
  const paths = operands.map((operand) => resolve(context, operand));
  // Diagnostics name the operand as typed, as GNU cat does.
  const nameOf = (index: number): string => operands[index] ?? paths[index] ?? "";

  // `cat big.log | head -20` is the one place the planner's demand hint pays
  // for itself: without it `cat` reads the whole file and `head` throws the
  // rest away. With it the read is a bounded range, same as `head big.log`.
  if (paths.length === 1 && context.limitHint !== null) {
    const only = paths[0] ?? "";
    const opened = openForRead(context.fs, only);
    if (opened.kind === "file") {
      return result(headOfFile(context, only, opened.size, context.limitHint));
    }
    if (opened.kind === "directory") {
      return fail(context, `${nameOf(0)}: ${IS_A_DIRECTORY}`);
    }
    const missing = opened.reason === NO_SUCH_FILE;
    return fail(context, missing ? unreadable(nameOf(0), null) : `${nameOf(0)}: ${opened.reason}`);
  }

  let failures = 0;
  const stream = (function* (): ByteStream {
    let next = 0;
    let most = paths.length;
    while (next < paths.length) {
      if (context.fs.retained.available === 0) {
        context.fs.retained.retain(1, "cat batch");
      }
      const pending = paths.slice(next, next + most);
      const batch = readBatch(context, pending, guard);
      if (batch === null && pending.length > 1) {
        // Halving finds the operand to take alone without looking the rest up each time.
        most = Math.ceil(pending.length / 2);
        continue;
      }
      most *= 2;
      const consumed = batch === null ? 0 : pending.length - batch.remaining.length;
      if (batch === null || consumed === 0) {
        const path = pending[0];
        if (path === undefined) return;
        const stat = context.fs.statTarget(path);
        if (stat === null || stat.type === "dir") {
          context.warn(unreadable(nameOf(next), stat));
          failures++;
        } else if (guard.refusesInode(nameOf(next), stat.ino)) {
          failures++;
        } else {
          guard.wrote = true;
          yield* streamFile(context, path, stat.size, "cat file");
        }
        next++;
        continue;
      }

      let held = 0;
      for (const bytes of batch.files.values()) held += bytes.length;
      const release = context.fs.retained.retain(held, "cat batch");
      try {
        const output = guard.afterBatch();
        for (let index = 0; index < consumed; index++) {
          const path = pending[index];
          if (path === undefined) continue;
          const bytes = batch.files.get(path);
          if (bytes === undefined) {
            context.warn(unreadable(nameOf(next + index), context.fs.statTarget(path)));
            failures++;
          } else if (guard.refusesRead(nameOf(next + index), bytes.length, output)) {
            failures++;
          } else {
            if (bytes.length > 0) guard.wrote = true;
            yield bytes;
          }
        }
      } finally {
        release();
      }
      next += consumed;
    }
  })();
  return { stdout: stream, status: () => failureStatus(failures), truncated: () => false };
}

export const head: Command = (context) => {
  try {
    // `head -20` is the spelling agents actually use, and a general flag
    // parser sees `-2` `-0` as two unknown flags. Strip the obsolete form
    // before parsing rather than teaching the parser about digits.
    const { argv, shorthand } = takeCountShorthand(context.argv);
    const parsed = parseFlags(argv, {
      boolean: new Set(["-q", "-v"]),
      valued: new Set(["-n", "-c", "--lines", "--bytes"]),
    });
    let wanted = shorthand ?? 10;
    /** `-n -N`, `-c -N`: all but the last N. */
    let allBut = false;
    let unit: "lines" | "bytes" = "lines";
    let headings: "auto" | "always" | "never" = "auto";
    for (const flag of parsed.flags) {
      if (flag.name === "-n" || flag.name === "--lines") {
        const value = flag.value ?? "";
        allBut = value.startsWith("-");
        wanted = count(allBut ? value.slice(1) : value, "-n");
        unit = "lines";
      } else if (flag.name === "-c" || flag.name === "--bytes") {
        const value = flag.value ?? "";
        allBut = value.startsWith("-");
        wanted = count(allBut ? value.slice(1) : value, "-c");
        unit = "bytes";
      } else if (flag.name === "-q") {
        headings = "never";
      } else if (flag.name === "-v") {
        headings = "always";
      }
    }
    const operands = parsed.operands;
    const selectStream = (source: ByteStream): ByteStream =>
      allBut
        ? allButLast(context, source, unit, wanted)
        : unit === "bytes"
          ? takeBytes(source, wanted)
          : takeLines(source, wanted);

    if (operands.length > 0) {
      let status = 0;
      const select = allBut
        ? (path: string, size: number) =>
            allButLast(context, streamFile(context, path, size, "head input"), unit, wanted)
        : null;
      const stdout = headFiles(
        context,
        operands,
        wanted,
        unit,
        headings,
        select,
        selectStream,
        () => {
          status = 1;
        },
      );
      return { stdout, status: () => status, truncated: () => false };
    }

    const source = context.stdin;
    if (source === null) return result(empty());
    const selected = selectStream(source);
    return result(headings === "always" ? headed("standard input", selected) : selected);
  } catch (error) {
    if (error instanceof UsageError) return fail(context, error.message, 2);
    throw error;
  }
};

function allButLast(
  context: CommandContext,
  source: ByteStream,
  unit: "lines" | "bytes",
  dropped: number,
): ByteStream {
  return unit === "lines"
    ? allButLastLines(source, dropped, context.fs.retained)
    : allButLastBytes(source, dropped, context.fs.retained);
}

async function* headFiles(
  context: CommandContext,
  operands: readonly string[],
  wanted: number,
  unit: "lines" | "bytes",
  headings: "auto" | "always" | "never",
  select: ((path: string, size: number) => ByteStream) | null,
  selectStream: (source: ByteStream) => ByteStream,
  failed: () => void,
): ByteStream {
  const showHeadings = headings === "always" || (headings === "auto" && operands.length > 1);
  let emittedSection = false;
  // `-` reads standard input; a second `-` finds it already drained.
  let stdin = context.stdin;
  for (const operand of operands) {
    if (operand === "-") {
      if (showHeadings) {
        if (emittedSection) yield encode("\n");
        yield encode("==> standard input <==\n");
        emittedSection = true;
      }
      yield* selectStream(stdin ?? empty());
      stdin = null;
      continue;
    }
    const path = resolve(context, operand);
    const opened = openForRead(context.fs, path);
    if (opened.kind === "unreadable") {
      context.warn(`cannot open '${operand}' for reading: ${opened.reason}`);
      failed();
      continue;
    }
    if (showHeadings) {
      if (emittedSection) yield encode("\n");
      yield encode(`==> ${operand} <==\n`);
      emittedSection = true;
    }
    if (opened.kind === "directory") {
      if (wanted === 0 && select === null) continue;
      // uutils head reports the failed copy this way and gives up on the operands left.
      context.warn(`error writing 'standard output': ${IS_A_DIRECTORY} (os error 21)`);
      failed();
      return;
    }
    if (select !== null) {
      yield* select(path, opened.size);
    } else if (unit === "lines") {
      yield* headOfFile(context, path, opened.size, wanted);
    } else if (wanted > 0) {
      yield context.fs.readRange(path, 0, Math.min(opened.size, wanted));
    }
  }
}

async function* headed(name: string, source: ByteStream): ByteStream {
  yield encode(`==> ${name} <==\n`);
  for await (const chunk of source) yield chunk;
}

/** Pull `-N` out of an argv, leaving the rest for the flag parser. */
function takeCountShorthand(argv: readonly string[]): {
  argv: string[];
  shorthand: number | null;
} {
  const rest: string[] = [];
  let shorthand: number | null = null;
  for (const [index, arg] of argv.entries()) {
    // `-n -5`: the `-5` is the count's value, not the obsolete form.
    const previous = argv[index - 1];
    const isValue =
      previous === "-n" || previous === "-c" || previous === "--lines" || previous === "--bytes";
    if (/^-[0-9]+$/.test(arg) && !isValue) {
      shorthand = Number(arg.slice(1));
      continue;
    }
    rest.push(arg);
  }
  return { argv: rest, shorthand };
}

export function* streamFile(
  context: CommandContext,
  path: string,
  size: number,
  label: string,
): ByteStream {
  let offset = 0;
  while (offset < size) {
    if (context.fs.retained.available === 0) context.fs.retained.retain(1, label);
    const length = Math.min(context.fs.readBudget, context.fs.retained.available, size - offset);
    const release = context.fs.retained.retain(length, label);
    try {
      yield context.fs.readRange(path, offset, length);
    } finally {
      release();
    }
    offset += length;
  }
}

/**
 * `head -N file` without reading the file: read a probe from the front and
 * extend only if it held fewer than N newlines.
 */
async function* takeLines(source: ByteStream, wanted: number): ByteStream {
  if (wanted === 0) return;
  let seen = 0;
  for await (const chunk of source) {
    for (let index = 0; index < chunk.length; index++) {
      if (chunk[index] !== NEWLINE) continue;
      seen++;
      if (seen < wanted) continue;
      const end = index + 1;
      try {
        yield chunk.subarray(0, end);
      } finally {
        restoreUnused(source, chunk.subarray(end));
      }
      return;
    }
    yield chunk;
  }
}

async function* takeBytes(source: ByteStream, wanted: number): ByteStream {
  if (wanted === 0) return;
  let sent = 0;
  for await (const chunk of source) {
    const room = wanted - sent;
    if (room <= 0) return;
    if (chunk.length <= room) {
      sent += chunk.length;
      yield chunk;
      continue;
    }
    try {
      yield chunk.subarray(0, room);
    } finally {
      restoreUnused(source, chunk.subarray(room));
    }
    return;
  }
}

/** `head -N file` in one `readRange`, extended only if the probe fell short. */
function* headOfFile(
  context: CommandContext,
  path: string,
  size: number,
  wanted: number,
): ByteStream {
  if (wanted === 0 || size === 0) return;
  let span = Math.min(size, Math.max(LINE_PROBE, wanted * 128));
  for (;;) {
    const release = context.fs.retained.retain(span, "head range probe");
    try {
      const bytes = context.fs.readRange(path, 0, span);
      let seen = 0;
      for (let index = 0; index < bytes.length; index++) {
        if (bytes[index] !== NEWLINE) continue;
        seen++;
        if (seen < wanted) continue;
        yield bytes.subarray(0, index + 1);
        return;
      }
      // Fewer newlines than asked for: either the file is shorter than N
      // lines, or the probe was.
      if (span >= size) {
        yield bytes;
        return;
      }
    } finally {
      release();
    }
    span = Math.min(size, span * 4);
  }
}

export const readCommands: ReadonlyMap<string, Command> = new Map([
  ["cat", cat],
  ["head", head],
]);

export { concat };
