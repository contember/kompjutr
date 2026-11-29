// `tac` as uutils 0.2.2 runs it: each input's records in reverse order, a
// record ending at its separator (or starting at it under `-b`). An input is
// held whole under the retained budget, since its last record comes first.

import { type ByteStream, concat, drainBounded, encode } from "../../exec/bytes.js";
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

/** The records of `bytes` in reverse order, each keeping its separator, in chunks of about 64 KiB. */
function* reverseRecords(
  bytes: Uint8Array,
  separator: Uint8Array,
  before: boolean,
): Generator<Uint8Array, void, undefined> {
  const bounds: number[] = [0];
  for (let index = indexOf(bytes, separator, 0); index !== -1; ) {
    const cut = before ? index : index + separator.length;
    if (cut > 0 && cut < bytes.length) bounds.push(cut);
    index = indexOf(bytes, separator, index + separator.length);
  }
  bounds.push(bytes.length);
  let batch: Uint8Array[] = [];
  let size = 0;
  for (let index = bounds.length - 1; index > 0; index--) {
    const record = bytes.subarray(bounds[index - 1] ?? 0, bounds[index] ?? 0);
    batch.push(record);
    size += record.length;
    if (size >= CHUNK_BYTES) {
      yield concat(batch);
      batch = [];
      size = 0;
    }
  }
  if (size > 0) yield concat(batch);
}

function indexOf(bytes: Uint8Array, needle: Uint8Array, from: number): number {
  if (needle.length === 1) return bytes.indexOf(needle[0] ?? 0, from);
  for (let index = from; index + needle.length <= bytes.length; index++) {
    let found = true;
    for (let offset = 0; offset < needle.length && found; offset++) {
      found = bytes[index + offset] === needle[offset];
    }
    if (found) return index;
  }
  return -1;
}
