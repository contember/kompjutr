// `tac` as uutils 0.2.2 runs it: each input's records in reverse order, a
// record ending at its separator (or starting at it under `-b`). An input is
// held whole under the retained budget, since its last record comes first.

import { type ByteStream, concat, encode } from "../../exec/bytes.js";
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
      const parts: Uint8Array[] = [];
      const releases: Array<() => void> = [];
      try {
        for await (const chunk of opened.stream) {
          releases.push(context.fs.retained.retain(chunk.length, "tac input"));
          parts.push(chunk);
        }
        const bytes = concat(parts);
        const reversed = reverseRecords(bytes, separator, before);
        if (reversed.length > 0) yield reversed;
      } finally {
        for (const release of releases) release();
      }
    }
  })();
  return { stdout, status: () => status, truncated: () => false };
};

/** The records of `bytes` in reverse order, each keeping its separator. */
function reverseRecords(bytes: Uint8Array, separator: Uint8Array, before: boolean): Uint8Array {
  const bounds: number[] = [0];
  for (let index = indexOf(bytes, separator, 0); index !== -1; ) {
    const cut = before ? index : index + separator.length;
    if (cut > 0 && cut < bytes.length) bounds.push(cut);
    index = indexOf(bytes, separator, index + separator.length);
  }
  bounds.push(bytes.length);
  const records: Uint8Array[] = [];
  for (let index = bounds.length - 1; index > 0; index--) {
    records.push(bytes.subarray(bounds[index - 1] ?? 0, bounds[index] ?? 0));
  }
  return concat(records);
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
