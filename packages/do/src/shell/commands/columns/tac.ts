// `tac` as uutils 0.2.2 runs it: each input's records in reverse order, a
// record ending at its separator (or starting at it under `-b`). An input is
// held whole under the retained budget, since its last record comes first.

import { type ByteStream, drainBounded, encode } from "../../exec/bytes.js";
import type { Command } from "../../exec/context.js";
import {
  type ClapCommand,
  ClapError,
  type ClapParsed,
  has,
  last,
  parseClap,
  withBuiltins,
} from "./clap.js";
import { open, quote } from "./records.js";
import { failWith, refuse, refuseBuiltins } from "./refusal.js";

const TAC: ClapCommand = {
  name: "tac",
  usage: "tac [OPTION]... [FILE]...",
  options: withBuiltins([
    { id: "before", long: "before", short: "b" },
    { id: "regex", long: "regex", short: "r" },
    { id: "separator", long: "separator", short: "s", value: "STRING" },
  ]),
};

export const tac: Command = (context) => {
  let parsed: ClapParsed;
  try {
    parsed = parseClap(TAC, context.argv);
  } catch (error) {
    if (error instanceof ClapError) return failWith(context, error.rendered);
    throw error;
  }
  const builtin = refuseBuiltins(context, parsed);
  if (builtin !== null) return builtin;
  if (has(parsed, "regex")) return refuse(context, "-r");
  const before = has(parsed, "before");
  const separator = encode(last(parsed, "separator") ?? "\n");
  if (separator.length === 0) return refuse(context, "an empty separator");
  const operands = parsed.operands.length === 0 ? ["-"] : parsed.operands;

  let status = 0;
  const stdout = (async function* (): ByteStream {
    for (const operand of operands) {
      const opened = open(context, operand, true);
      if (opened.kind !== "stream") {
        const reason = opened.kind === "missing" ? "No such file or directory" : "Is a directory";
        context.warn(`failed to open ${quote(operand)} for reading: ${reason}`);
        status = 1;
        continue;
      }
      // The input is held once; records leave as views of it, joined into
      // bounded chunks that are reserved while they are out.
      const held = await drainBounded(opened.stream, context.fs.retained, "tac input");
      try {
        for (const chunk of reverseRecords(held.bytes, separator, before)) {
          const release = context.fs.retained.retain(chunk.length, "tac output");
          try {
            yield chunk;
          } finally {
            release();
          }
        }
      } finally {
        held.release();
      }
    }
  })();
  return { stdout, status: () => status, truncated: () => false };
};

const CHUNK_BYTES = 64 * 1024;

/**
 * The records of `bytes` in reverse order, each keeping its separator, copied
 * into chunks of about 64 KiB. Separators are matched from the end, as uutils
 * does (`tac -s aa` on `xaaay` splits `xa|aay`), so the scan keeps no
 * per-record state.
 */
function* reverseRecords(
  bytes: Uint8Array,
  separator: Uint8Array,
  before: boolean,
): Generator<Uint8Array, void, undefined> {
  const out = new ChunkWriter();
  let end = bytes.length;
  for (let match = lastMatch(bytes, separator, bytes.length - separator.length); match !== -1; ) {
    const cut = before ? match : match + separator.length;
    if (cut > 0 && cut < end) {
      yield* out.write(bytes.subarray(cut, end));
      end = cut;
    }
    match = lastMatch(bytes, separator, match - separator.length);
  }
  if (end > 0) yield* out.write(bytes.subarray(0, end));
  yield* out.flush();
}

/** The last index at or below `maxStart` where `needle` occurs, or -1. */
function lastMatch(bytes: Uint8Array, needle: Uint8Array, maxStart: number): number {
  // A negative start would make lastIndexOf search from the far end.
  if (maxStart < 0) return -1;
  if (needle.length === 1) return bytes.lastIndexOf(needle[0] ?? 0, maxStart);
  for (let index = maxStart; index >= 0; index--) {
    let found = true;
    for (let offset = 0; offset < needle.length && found; offset++) {
      found = bytes[index + offset] === needle[offset];
    }
    if (found) return index;
  }
  return -1;
}

/** Copies records into one reused 64 KiB buffer; a larger record leaves as itself. */
class ChunkWriter {
  #buffer = new Uint8Array(CHUNK_BYTES);
  #size = 0;

  *write(record: Uint8Array): Generator<Uint8Array, void, undefined> {
    if (this.#size + record.length > CHUNK_BYTES) yield* this.flush();
    if (record.length >= CHUNK_BYTES) {
      yield record;
      return;
    }
    this.#buffer.set(record, this.#size);
    this.#size += record.length;
  }

  *flush(): Generator<Uint8Array, void, undefined> {
    if (this.#size === 0) return;
    // The consumer may keep the chunk, so it gets a copy and the buffer is reused.
    yield this.#buffer.slice(0, this.#size);
    this.#size = 0;
  }
}
