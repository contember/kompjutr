// `cmp` as GNU diffutils 3.12 runs it: the first differing byte and its line,
// or which input ended first. Both inputs stream; nothing is held beyond the
// current chunk of each. `-l` and the skip operands are refused.

import { type ByteStream, close, empty, encode } from "../../exec/bytes.js";
import type { Command, CommandContext, CommandResult } from "../../exec/context.js";
import { resolve } from "../../exec/execute.js";
import { streamFile } from "../read.js";

const TRY = "cmp: Try 'cmp --help' for more information.\n";
const TROUBLE = 2;

export const cmp: Command = async (context) => {
  let silent = false;
  let printBytes = false;
  let limit = Number.POSITIVE_INFINITY;
  const operands: string[] = [];
  const argv = context.argv;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] ?? "";
    if (arg === "--") {
      operands.push(...argv.slice(index + 1));
      break;
    }
    if (arg === "-" || !arg.startsWith("-")) {
      operands.push(arg);
      continue;
    }
    if (arg.startsWith("--")) {
      const [name = "", attached] = arg.slice(2).split(/=(.*)/s, 2);
      if (name === "silent" || name === "quiet") silent = true;
      else if (name === "print-bytes") printBytes = true;
      else if (name === "bytes") {
        const value = attached ?? argv[++index];
        const parsed = byteCount(value);
        if (parsed === "suffix") return refuse(context, "a --bytes multiplier suffix");
        if (parsed === null) return usage(context, `invalid --bytes value '${value ?? ""}'`);
        limit = parsed;
      } else if (name === "verbose" || name === "ignore-initial") {
        return refuse(context, `--${name}`);
      } else {
        return usage(context, `unrecognized option '${arg}'`);
      }
      continue;
    }
    for (let at = 1; at < arg.length; at++) {
      const letter = arg.charAt(at);
      if (letter === "s") silent = true;
      else if (letter === "b") printBytes = true;
      else if (letter === "n") {
        const value = at + 1 < arg.length ? arg.slice(at + 1) : argv[++index];
        const parsed = byteCount(value);
        if (parsed === "suffix") return refuse(context, "a --bytes multiplier suffix");
        if (parsed === null) return usage(context, `invalid --bytes value '${value ?? ""}'`);
        limit = parsed;
        break;
      } else if (letter === "l" || letter === "i") {
        return refuse(context, `-${letter}`);
      } else {
        return usage(context, `invalid option -- '${letter}'`);
      }
    }
  }
  if (operands.length === 0) return usage(context, "missing operand after 'cmp'");
  if (operands.length > 2) return refuse(context, "a skip operand");
  const names: [string, string] = [operands[0] ?? "-", operands[1] ?? "-"];
  // One input named twice is equal to itself, as GNU cmp decides before reading.
  const [first, second] = names.map((name) => (name === "-" ? "-" : resolve(context.cwd, name)));
  if (first === second && (first === "-" || context.fs.statTarget(first ?? "") !== null)) {
    return finished(0);
  }

  const streams: ByteStream[] = [];
  for (const name of names) {
    const opened = openInput(context, name);
    if (typeof opened === "string") {
      if (!silent) context.warn(`${name}: ${opened}`);
      return { stdout: empty(), status: () => TROUBLE, truncated: () => false };
    }
    streams.push(opened);
  }
  const [left, right] = [
    new ByteReader(streams[0] ?? empty()),
    new ByteReader(streams[1] ?? empty()),
  ];

  try {
    return await compare(left, right, names, limit, silent, printBytes, context);
  } finally {
    await close(streams[0] ?? null);
    await close(streams[1] ?? null);
  }
};

async function compare(
  left: ByteReader,
  right: ByteReader,
  names: readonly [string, string],
  limit: number,
  silent: boolean,
  printBytes: boolean,
  context: CommandContext,
): Promise<CommandResult> {
  let line = 1;
  let lastByte = -1;
  for (let offset = 0; offset < limit; offset++) {
    const [a, b] = [await left.next(), await right.next()];
    if (a === b) {
      if (a === -1) return finished(0);
      if (a === 0x0a) line++;
      lastByte = a;
      continue;
    }
    if (a !== -1 && b !== -1) {
      if (silent) return finished(1);
      const detail = printBytes ? ` is ${octal(a)} ${shown(a)} ${octal(b)} ${shown(b)}` : "";
      // The C locale's wording: "char", unless -b prints the bytes.
      const unit = printBytes ? "byte" : "char";
      const text = `${names[0]} ${names[1]} differ: ${unit} ${offset + 1}, line ${line}${detail}\n`;
      return finished(1, encode(text));
    }
    if (!silent) {
      const ended = names[a === -1 ? 0 : 1];
      context.warn(
        offset === 0
          ? `EOF on ${ended} which is empty`
          : `EOF on ${ended} after byte ${offset}, ${lastByte === 0x0a ? `line ${line - 1}` : `in line ${line}`}`,
      );
    }
    return finished(1);
  }
  return finished(0);
}

function finished(status: number, bytes?: Uint8Array): CommandResult {
  const stdout = (function* () {
    if (bytes !== undefined) yield bytes;
  })();
  return { stdout, status: () => status, truncated: () => false };
}

function openInput(context: CommandContext, name: string): ByteStream | string {
  if (name === "-") return context.stdin ?? empty();
  const path = resolve(context.cwd, name);
  const stat = context.fs.statTarget(path);
  if (stat === null) return "No such file or directory";
  if (stat.type === "dir") return "Is a directory";
  return streamFile(context, path, stat.size, "cmp input");
}

/** GNU's `--bytes` takes a decimal count with an optional multiplier suffix; only plain counts here. */
function byteCount(value: string | undefined): number | "suffix" | null {
  if (value === undefined) return null;
  if (/^[0-9]+$/.test(value)) return Number(value);
  return /^[0-9]+[A-Za-z]+$/.test(value) ? "suffix" : null;
}

function octal(byte: number): string {
  return byte.toString(8).padStart(3, " ");
}

/** `cat -v` notation, as cmp -b prints a byte. */
function shown(byte: number): string {
  const high = byte >= 0x80 ? "M-" : "";
  const low = byte & 0x7f;
  if (low < 0x20) return `${high}^${String.fromCharCode(low + 0x40)}`;
  if (low === 0x7f) return `${high}^?`;
  return `${high}${String.fromCharCode(low)}`;
}

function usage(context: CommandContext, message: string): CommandResult {
  context.diagnostic(encode(`cmp: ${message}\n${TRY}`));
  return { stdout: empty(), status: () => TROUBLE, truncated: () => false };
}

function refuse(context: CommandContext, what: string): CommandResult {
  context.warn(`${what} is not supported`);
  return { stdout: empty(), status: () => TROUBLE, truncated: () => false };
}

/** One byte at a time over a chunked stream, -1 at its end. */
class ByteReader {
  #chunk: Uint8Array = new Uint8Array();
  #at = 0;
  #done = false;

  constructor(private readonly stream: ByteStream) {}

  async next(): Promise<number> {
    while (this.#at >= this.#chunk.length) {
      if (this.#done) return -1;
      const step = await this.stream.next();
      if (step.done === true) {
        this.#done = true;
        return -1;
      }
      this.#chunk = step.value;
      this.#at = 0;
    }
    return this.#chunk[this.#at++] ?? -1;
  }
}
