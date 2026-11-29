// `paste` as uutils 0.2.2 runs it: corresponding lines of each input joined
// by the delimiter list, used cyclically; `-s` joins each input's own lines.
// A missing input fails before any output. Inputs stream line by line, and
// each `-` reads the next line of the one shared stdin.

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
import { OutputBuffer, open, type Record, records } from "./records.js";
import { failWith, refuseBuiltins } from "./refusal.js";

const PASTE: ClapCommand = {
  name: "paste",
  usage: "paste [OPTIONS] [FILE]...",
  options: withBuiltins([
    { id: "serial", long: "serial", short: "s" },
    { id: "delimiters", long: "delimiters", short: "d", value: "LIST" },
    { id: "zero-terminated", long: "zero-terminated", short: "z" },
  ]),
};

const ESCAPES: ReadonlyMap<string, string> = new Map([
  ["n", "\n"],
  ["t", "\t"],
  ["\\", "\\"],
  ["0", ""],
]);

export const paste: Command = (context) => {
  let parsed: ClapParsed;
  try {
    parsed = parseClap(PASTE, context.argv);
  } catch (error) {
    if (error instanceof ClapError) return failWith(context, error.rendered);
    throw error;
  }
  const builtin = refuseBuiltins(context, parsed);
  if (builtin !== null) return builtin;
  const list = last(parsed, "delimiters") ?? "\t";
  const decoded = delimiterList(list);
  if (decoded === null) {
    context.warn(`delimiter list ends with an unescaped backslash: ${list}`);
    return { stdout: (function* () {})(), status: () => 1, truncated: () => false };
  }
  const delimiters: readonly Uint8Array[] = decoded;
  const terminator = has(parsed, "zero-terminated") ? 0 : 0x0a;
  const operands = parsed.operands.length === 0 ? ["-"] : parsed.operands;

  const stdin =
    context.stdin === null ? null : records(context.stdin, terminator, context.fs.retained);
  const inputs: Array<AsyncGenerator<Record, void, undefined> | null> = [];
  for (const operand of operands) {
    if (operand === "-") {
      inputs.push(stdin);
      continue;
    }
    const opened = open(context, operand, false);
    if (opened.kind !== "stream") {
      context.warn(opened.kind === "missing" ? "No such file or directory" : "Is a directory");
      return { stdout: (function* () {})(), status: () => 1, truncated: () => false };
    }
    inputs.push(records(opened.stream, terminator, context.fs.retained));
  }

  const end = Uint8Array.of(terminator);
  const stdout = (async function* (): ByteStream {
    try {
      yield* pasted();
    } finally {
      // A consumer that stops early releases every input's held chunk and line.
      for (const input of new Set(inputs)) await input?.return();
    }
  })();
  async function* pasted(): ByteStream {
    const out = new OutputBuffer();
    if (has(parsed, "serial")) {
      for (const input of inputs) {
        let index = 0;
        let any = false;
        for await (const record of input ?? []) {
          if (any) out.push(delimiters[index++ % delimiters.length] ?? empty);
          out.push(record.bytes);
          any = true;
        }
        out.push(end);
        if (out.full) yield* flush(out);
      }
    } else {
      const done = inputs.map((input) => input === null);
      for (;;) {
        const parts: Uint8Array[] = [];
        let produced = false;
        for (const [index, input] of inputs.entries()) {
          let bytes: Uint8Array = empty;
          if (input !== null && done[index] !== true) {
            const next = await input.next();
            if (next.done === true) done[index] = true;
            else {
              bytes = next.value.bytes;
              produced = true;
            }
          }
          if (index > 0) parts.push(delimiters[(index - 1) % delimiters.length] ?? empty);
          parts.push(bytes);
        }
        if (!produced) break;
        out.push(concat(parts));
        out.push(end);
        if (out.full) yield* flush(out);
      }
    }
    yield* flush(out);
  }
  return { stdout, status: () => 0, truncated: () => false };
};

const empty: Uint8Array = new Uint8Array();

function* flush(out: OutputBuffer): Generator<Uint8Array, void, undefined> {
  const chunk = out.take();
  if (chunk !== null) yield chunk;
}

/** `-d LIST` with `\n`, `\t`, `\\`, and `\0` (no delimiter) decoded; null when it ends in a lone `\`. */
function delimiterList(list: string): Uint8Array[] | null {
  const delimiters: Uint8Array[] = [];
  for (let index = 0; index < list.length; index++) {
    const char = list.charAt(index);
    if (char === "\\") {
      if (index + 1 >= list.length) return null;
      const next = list.charAt(++index);
      delimiters.push(encode(ESCAPES.get(next) ?? next));
      continue;
    }
    delimiters.push(encode(char));
  }
  return delimiters.length === 0 ? [empty] : delimiters;
}
