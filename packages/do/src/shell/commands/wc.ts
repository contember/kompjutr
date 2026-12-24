// `wc` in GNU's layout: one row per input, named after the operand, then a
// `total` row when there are several operands. Columns share one width: the
// digits of the operands' combined size, at least 7 when an input is not a
// regular file, and 1 when a single input prints a single count.

import { type ByteStream, encode, NEWLINE, one } from "../exec/bytes.js";
import { type Command, DEV_NULL } from "../exec/context.js";
import { resolve } from "../exec/execute.js";
import { parseFlags } from "./flags.js";
import { IS_A_DIRECTORY, openForRead } from "./operand.js";
import { streamFile } from "./read.js";

interface Counts {
  lines: number;
  words: number;
  characters: number;
  bytes: number;
  /** `-L`: the widest line in display columns; the total row takes the maximum. */
  longest: number;
}

type Column = keyof Counts;

export const wc: Command = async (context) => {
  const parsed = parseFlags(context.argv, {
    boolean: new Set([
      "-l",
      "-c",
      "-w",
      "-m",
      "-L",
      "--lines",
      "--bytes",
      "--words",
      "--chars",
      "--max-line-length",
    ]),
    valued: new Set(),
  });
  const columns = selectedColumns(new Set(parsed.flags.map((flag) => flag.name)));
  const operands = parsed.operands.length === 0 ? ["-"] : parsed.operands;

  let status = 0;
  let size = 0;
  let irregular = false;
  // An operand that does not open prints no row; a directory prints zeros. Both fail.
  const inputs: Array<{
    name: string | null;
    source: ByteStream | null;
    problem: string | null;
  }> = [];
  for (const operand of operands) {
    if (operand === "-") {
      irregular = true;
      const name = parsed.operands.length === 0 ? null : "-";
      inputs.push({ name, source: context.stdin, problem: null });
      continue;
    }
    const path = resolve(context.cwd, operand);
    const opened = openForRead(context.fs, path);
    if (opened.kind === "unreadable") {
      inputs.push({ name: operand, source: null, problem: opened.reason });
      continue;
    }
    if (opened.kind === "directory") {
      irregular = true;
      inputs.push({ name: operand, source: null, problem: IS_A_DIRECTORY });
      continue;
    }
    // The null device is no regular file, so it widens the columns as stdin does.
    if (path === DEV_NULL) irregular = true;
    size += opened.size;
    const source = streamFile(context, path, opened.size, "wc input");
    inputs.push({ name: operand, source, problem: null });
  }

  const width =
    inputs.length === 1 && columns.length === 1
      ? 1
      : Math.max(String(size).length, irregular ? 7 : 1);
  const total: Counts = { lines: 0, words: 0, characters: 0, bytes: 0, longest: 0 };
  const rows: string[] = [];
  for (const input of inputs) {
    if (input.problem !== null) {
      context.warn(`${input.name ?? "-"}: ${input.problem}`);
      status = 1;
      if (input.problem !== IS_A_DIRECTORY) continue;
    }
    const counts = await count(input.source);
    for (const column of columns) {
      total[column] =
        column === "longest"
          ? Math.max(total[column], counts[column])
          : total[column] + counts[column];
    }
    rows.push(row(counts, columns, width, input.name));
  }
  if (operands.length > 1) rows.push(row(total, columns, width, "total"));

  const output = rows.join("");
  return { stdout: one(encode(output)), status: () => status, truncated: () => false };
};

/** GNU's column order, whatever order the flags came in. */
function selectedColumns(flags: ReadonlySet<string>): Column[] {
  if (flags.size === 0) return ["lines", "words", "bytes"];
  const columns: Column[] = [];
  if (flags.has("-l") || flags.has("--lines")) columns.push("lines");
  if (flags.has("-w") || flags.has("--words")) columns.push("words");
  if (flags.has("-m") || flags.has("--chars")) columns.push("characters");
  if (flags.has("-c") || flags.has("--bytes")) columns.push("bytes");
  if (flags.has("-L") || flags.has("--max-line-length")) columns.push("longest");
  return columns;
}

function row(
  counts: Counts,
  columns: readonly Column[],
  width: number,
  name: string | null,
): string {
  const cells = columns.map((column) => String(counts[column]).padStart(width));
  return `${cells.join(" ")}${name === null ? "" : ` ${name}`}\n`;
}

async function count(source: ByteStream | null): Promise<Counts> {
  const counts: Counts = { lines: 0, words: 0, characters: 0, bytes: 0, longest: 0 };
  if (source === null) return counts;
  let inWord = false;
  let column = 0;
  const measure = (character: string): void => {
    counts.characters++;
    if (character === "\t") column += 8 - (column % 8);
    else if (character === "\n" || character === "\r" || character === "\f") {
      counts.longest = Math.max(counts.longest, column);
      column = 0;
    } else column += displayWidth(character);
  };
  // A leading U+FEFF is a character: coreutils counts it.
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  for await (const chunk of source) {
    counts.bytes += chunk.length;
    for (const character of decoder.decode(chunk, { stream: true })) measure(character);
    for (let index = 0; index < chunk.length; index++) {
      const byte = chunk[index];
      if (byte === NEWLINE) counts.lines++;
      // A word is a run of anything that is not whitespace, counted as the
      // run starts so the stream is never buffered.
      const blank = byte === 0x20 || byte === 0x09 || byte === NEWLINE || byte === 0x0d;
      if (blank) inWord = false;
      else if (!inWord) {
        inWord = true;
        counts.words++;
      }
    }
  }
  for (const character of decoder.decode()) measure(character);
  counts.longest = Math.max(counts.longest, column);
  return counts;
}

const ZERO_WIDTH = /^[\p{Cc}\p{Mn}\p{Me}\p{Cf}\uFFFD]$/u;
/**
 * Emoji shown as emoji by default, which wcwidth draws two columns wide; a
 * regional indicator is one column, so a flag pair is two.
 */
const EMOJI = /^(?!\p{Regional_Indicator})\p{Emoji_Presentation}$/u;

/** wcwidth for the code points agents meet: CJK and emoji are wide, marks and controls zero. */
function displayWidth(character: string): number {
  if (ZERO_WIDTH.test(character)) return 0;
  if (EMOJI.test(character)) return 2;
  const code = character.codePointAt(0) ?? 0;
  const wide =
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1f64f) ||
    (code >= 0x1f900 && code <= 0x1f9ff) ||
    (code >= 0x20000 && code <= 0x3fffd);
  return wide ? 2 : 1;
}
