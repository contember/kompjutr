// `tail`. A file is read from the end in widening range probes; `-n +N`
// streams from line N without buffering lines.

import { type ByteStream, empty, encode, lines, NEWLINE, one, terminated } from "../exec/bytes.js";
import { type Command, type CommandContext, fail, result } from "../exec/context.js";
import { resolve } from "../exec/execute.js";
import { count, UsageError } from "./flags.js";
import { fileStream, LINE_PROBE } from "./read.js";

interface ByteSelection {
  readonly from: boolean;
  readonly count: number;
}

export const tail: Command = (context) => {
  try {
    let wanted = 10;
    // `-n +N` starts at line N instead of keeping the last N.
    let fromLine: number | null = null;
    /** `-c N` keeps the last N bytes, `-c +N` starts at byte N. */
    const bytes: { selection: ByteSelection | null } = { selection: null };
    const setLines = (value: string): void => {
      bytes.selection = null;
      if (value.startsWith("+")) {
        fromLine = count(value.slice(1), "-n");
        return;
      }
      wanted = count(value, "-n");
      fromLine = null;
    };
    const setBytes = (value: string): void => {
      const from = value.startsWith("+");
      bytes.selection = { from, count: count(from ? value.slice(1) : value, "-c") };
    };
    const operands: string[] = [];
    for (let index = 0; index < context.argv.length; index++) {
      const arg = context.argv[index];
      if (arg === undefined) continue;
      if (/^-[0-9]+$/.test(arg)) {
        setLines(arg.slice(1));
        continue;
      }
      if (arg === "-n" || arg === "--lines") {
        setLines(context.argv[index + 1] ?? "");
        index++;
        continue;
      }
      if (/^-n\+?[0-9]+$/.test(arg)) {
        setLines(arg.slice(2));
        continue;
      }
      if (arg === "-c" || arg === "--bytes") {
        setBytes(context.argv[index + 1] ?? "");
        index++;
        continue;
      }
      if (/^-c\+?[0-9]+$/.test(arg)) {
        setBytes(arg.slice(2));
        continue;
      }
      if (arg.startsWith("--bytes=")) {
        setBytes(arg.slice("--bytes=".length));
        continue;
      }
      if (arg !== "-" && arg.startsWith("-")) throw new UsageError(`invalid option -- '${arg}'`);
      operands.push(arg);
    }

    const byteSelection = bytes.selection;
    const lineStart = fromLine;
    /** One operand's tail, or null when it does not exist; `-` is standard input. */
    const select = (operand: string): ByteStream | null => {
      if (operand === "-") {
        const source = context.stdin ?? empty();
        if (byteSelection !== null) {
          return byteSelection.from
            ? skipBytes(source, Math.max(0, byteSelection.count - 1))
            : lastBytes(source, byteSelection.count, context.fs.retained);
        }
        if (lineStart !== null) return skipLines(source, Math.max(0, lineStart - 1));
        return lastLines(source, wanted, context.fs.retained);
      }
      const path = resolve(context.cwd, operand);
      const stat = context.fs.stat(path);
      if (stat === null) return null;
      if (byteSelection !== null) {
        if (byteSelection.from) {
          return skipBytes(fileStream(context, [operand]), Math.max(0, byteSelection.count - 1));
        }
        const length = Math.min(stat.size, byteSelection.count);
        return byteRange(context, path, stat.size - length, length);
      }
      if (lineStart !== null) {
        return skipLines(fileStream(context, [operand]), Math.max(0, lineStart - 1));
      }
      // A file is read from the end: probe backwards until enough newlines are
      // in hand. Reading the whole file to keep its last twenty lines is the
      // thing this shell exists not to do.
      return tailOfFile(context, path, stat.size, wanted);
    };
    const missing = (operand: string): string =>
      `cannot open '${operand}' for reading: No such file or directory`;

    if (operands.length <= 1) {
      const only = operands[0] ?? "-";
      const selected = select(only);
      return selected === null ? fail(context, missing(only)) : result(selected);
    }

    // Several operands each get their own tail under a `==> name <==` heading.
    let status = 0;
    const stdout = (async function* (): ByteStream {
      let emitted = false;
      for (const operand of operands) {
        const selected = select(operand);
        if (selected === null) {
          context.warn(missing(operand));
          status = 1;
          continue;
        }
        const name = operand === "-" ? "standard input" : operand;
        yield encode(`${emitted ? "\n" : ""}==> ${name} <==\n`);
        emitted = true;
        yield* selected;
      }
    })();
    return { stdout, status: () => status, truncated: () => false };
  } catch (error) {
    if (error instanceof UsageError) return fail(context, error.message, 2);
    throw error;
  }
};

/** Drops the first `skipped` lines and streams the rest without buffering lines. */
async function* skipLines(source: ByteStream, skipped: number): ByteStream {
  let seen = 0;
  for await (const chunk of source) {
    if (seen >= skipped) {
      yield chunk;
      continue;
    }
    for (let index = 0; index < chunk.length; index++) {
      if (chunk[index] !== NEWLINE) continue;
      seen++;
      if (seen < skipped) continue;
      if (index + 1 < chunk.length) yield chunk.subarray(index + 1);
      break;
    }
  }
}

/** A file's byte range, read in statement-sized pieces. */
function* byteRange(
  context: CommandContext,
  path: string,
  offset: number,
  length: number,
): ByteStream {
  const end = offset + length;
  for (let at = offset; at < end; at += context.fs.readBudget) {
    const piece = Math.min(context.fs.readBudget, end - at);
    const release = context.fs.retained.retain(piece, "tail byte range");
    try {
      yield context.fs.readRange(path, at, piece);
    } finally {
      release();
    }
  }
}

async function* skipBytes(source: ByteStream, skipped: number): ByteStream {
  let left = skipped;
  for await (const chunk of source) {
    if (left >= chunk.length) {
      left -= chunk.length;
      continue;
    }
    yield left === 0 ? chunk : chunk.subarray(left);
    left = 0;
  }
}

async function* lastBytes(
  source: ByteStream,
  wanted: number,
  retained: CommandContext["fs"]["retained"],
): ByteStream {
  if (wanted === 0) return;
  const release = retained.retain(wanted, "tail byte buffer");
  try {
    let held = new Uint8Array(0);
    for await (const chunk of source) {
      const joined = new Uint8Array(held.length + chunk.length);
      joined.set(held);
      joined.set(chunk, held.length);
      held = joined.length > wanted ? joined.slice(joined.length - wanted) : joined;
    }
    if (held.length > 0) yield held;
  } finally {
    release();
  }
}

/** A bounded ring buffer: memory is O(N), not O(input). */
async function* lastLines(
  source: ByteStream,
  wanted: number,
  retained: CommandContext["fs"]["retained"],
): ByteStream {
  if (wanted === 0) return;
  const held: Array<{ bytes: Uint8Array; release(): void }> = [];
  // A last line without a newline is written without one, as tail does.
  let lastByte: number | undefined;
  const observed = (async function* (): ByteStream {
    for await (const chunk of source) {
      if (chunk.length > 0) lastByte = chunk[chunk.length - 1];
      yield chunk;
    }
  })();
  try {
    for await (const text of lines(observed, retained)) {
      const release = retained.retain(text.length, "tail line buffer");
      held.push({ bytes: text.slice(), release });
      if (held.length > wanted) held.shift()?.release();
    }
    const last = held.pop();
    for await (const chunk of terminated(held.map((entry) => entry.bytes))) yield chunk;
    if (last !== undefined) {
      held.push(last);
      if (lastByte === NEWLINE) yield* terminated([last.bytes]);
      else yield last.bytes;
    }
  } finally {
    for (const entry of held) entry.release();
  }
}

async function* tailOfFile(
  context: CommandContext,
  path: string,
  size: number,
  wanted: number,
): ByteStream {
  if (wanted === 0 || size === 0) return;
  let span = Math.min(size, Math.max(LINE_PROBE, wanted * 128));
  for (;;) {
    const offset = Math.max(0, size - span);
    const release = context.fs.retained.retain(span, "tail range probe");
    try {
      const bytes = context.fs.readRange(path, offset, span);
      const newlines = countNewlines(bytes, offset === 0);
      if (newlines >= wanted || offset === 0) {
        for await (const chunk of lastLines(one(bytes), wanted, context.fs.retained)) yield chunk;
        return;
      }
      if (span >= size) {
        for await (const chunk of lastLines(one(bytes), wanted, context.fs.retained)) yield chunk;
        return;
      }
    } finally {
      release();
    }
    span = Math.min(size, span * 4);
  }
}

function countNewlines(bytes: Uint8Array, includeFirst: boolean): number {
  let found = includeFirst ? 1 : 0;
  for (let index = 0; index < bytes.length; index++) {
    if (bytes[index] === NEWLINE) found++;
  }
  return found;
}
