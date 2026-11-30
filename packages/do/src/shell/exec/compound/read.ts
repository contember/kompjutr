// `read`: one record from the stage's stdin, split on IFS into names.
//
// The pipeline borrows stdin for `read` in exact mode, so the bytes after the
// delimiter go back to the shared cursor for the next reader over a pipe too,
// as Bash gets by reading a pipe one byte at a time. The record held while the
// delimiter is sought is reserved against the retained budget, so a record
// too large fails the run instead of being cut (ADR-0027). `IFS` comes only
// from a prefix assignment: Bash ignores one inherited from the environment.

import { type ByteStream, restoreUnused } from "../bytes.js";
import type { CommandContext } from "../context.js";
import { utf8Locale } from "../expansion/segments.js";
import {
  type BuiltinOutcome,
  changesIfs,
  done,
  IDENTIFIER,
  located,
  refuse,
  type ShellBuiltin,
} from "./builtin-kit.js";

const DEFAULT_IFS = " \t\n";
const ENCODER = new TextEncoder();
const BACKSLASH = 0x5c;
const NEWLINE = 0x0a;
const USAGE =
  "read: usage: read [-ers] [-a array] [-d delim] [-i text] [-n nchars] [-N nchars] [-p prompt] [-t timeout] [-u fd] [name ...]\n";

interface ReadOptions {
  readonly raw: boolean;
  readonly delimiter: number;
  /** `-n`: stop after this many characters, or at the delimiter. */
  readonly limit: number | null;
  /** `-N`: exactly this many characters; the delimiter is ordinary and nothing splits. */
  readonly exact: number | null;
  readonly names: readonly string[];
}

/** The record with its backslashes removed, and which characters they protected. */
interface ReadRecord {
  readonly text: string;
  readonly escaped: ReadonlySet<number>;
  /** False when input ended before the delimiter or count. */
  readonly complete: boolean;
}

export function readBuiltin(prefixIfs: string | undefined): ShellBuiltin {
  return async (context, frame) => {
    const parsed = parseOptions(context);
    if ("result" in parsed) return parsed;
    const utf8 = utf8Locale(frame.shell.parameters());
    const record = await readRecord(context, parsed, utf8);
    const variables = frame.shell.variables;
    const values = assignments(record, parsed, prefixIfs ?? DEFAULT_IFS);
    for (const [name, value] of values) variables.set(name, value);
    return done(record.complete ? 0 : 1);
  };
}

function parseOptions(context: CommandContext): ReadOptions | BuiltinOutcome {
  const argv = context.argv;
  let raw = false;
  let delimiter = NEWLINE;
  let limit: number | null = null;
  let exact: number | null = null;
  let index = 0;
  for (; index < argv.length; index++) {
    const arg = argv[index] ?? "";
    if (arg === "--") {
      index++;
      break;
    }
    if (arg.length < 2 || !arg.startsWith("-")) break;
    for (let at = 1; at < arg.length; at++) {
      const letter = arg.charAt(at);
      if (letter === "r") raw = true;
      else if (letter === "s") continue;
      else if ("dnNp".includes(letter)) {
        // The value is the rest of this word, or the next word.
        let value = arg.slice(at + 1);
        if (value === "") {
          index++;
          const next = argv[index];
          if (next === undefined) {
            located(context, `read: -${letter}: option requires an argument`);
            context.diagnostic(ENCODER.encode(USAGE));
            return done(2);
          }
          value = next;
        }
        if (letter === "d") delimiter = value === "" ? 0 : (ENCODER.encode(value)[0] ?? 0);
        if (letter === "n" || letter === "N") {
          if (!/^[0-9]+$/.test(value)) {
            located(context, `read: ${value}: invalid number`);
            return done(1);
          }
          if (letter === "n") limit = Number(value);
          else exact = Number(value);
        }
        // `-p` prints its prompt only when input is a terminal, which it never is here.
        break;
      } else if ("atuei".includes(letter)) {
        return refuse(context, `-${letter} is not supported`);
      } else {
        located(context, `read: -${letter}: invalid option`);
        context.diagnostic(ENCODER.encode(USAGE));
        return done(2);
      }
    }
  }
  const names = argv.slice(index);
  if (changesIfs(names)) return refuse(context, "changing IFS is not supported");
  for (const name of names) {
    if (!IDENTIFIER.test(name)) {
      located(context, `read: \`${name}': not a valid identifier`);
      return done(1);
    }
  }
  return { raw, delimiter, limit, exact, names };
}

async function readRecord(
  context: CommandContext,
  options: ReadOptions,
  utf8: boolean,
): Promise<ReadRecord> {
  const count = options.exact ?? options.limit;
  const ordinaryDelimiter = options.exact !== null;
  const decoder = new TextDecoder();
  const pieces: string[] = [];
  const escaped = new Set<number>();
  let length = 0;
  let characters = 0;
  // Continuation bytes the current UTF-8 character still needs.
  let continuations = 0;
  let escapeNext = false;
  let reserved = 0;
  let release = (): void => {};
  const push = (text: string): void => {
    pieces.push(text);
    length += text.length;
  };
  const input: ByteStream | null = context.stdin;
  try {
    if (count === 0 || input === null) return { text: "", escaped, complete: count === 0 };
    for (;;) {
      const step = await input.next();
      if (step.done === true) break;
      const chunk = step.value;
      // Ordinary bytes are decoded a run at a time, straight from the chunk.
      let run = 0;
      const decodeRun = (end: number): void => {
        if (end > run) push(decoder.decode(chunk.subarray(run, end), { stream: true }));
      };
      // Whether the byte at `index` completed the counted characters.
      const counted = (index: number, byte: number): boolean => {
        if (utf8 && (byte & 0xc0) === 0x80) {
          continuations = Math.max(0, continuations - 1);
        } else {
          characters++;
          continuations = !utf8 ? 0 : byte >= 0xf0 ? 3 : byte >= 0xe0 ? 2 : byte >= 0xc0 ? 1 : 0;
        }
        if (count === null || characters < count || continuations > 0) return false;
        decodeRun(index + 1);
        restoreUnused(input, chunk.subarray(index + 1));
        return true;
      };
      for (let index = 0; index < chunk.length; index++) {
        const byte = chunk[index] ?? 0;
        if (count !== null && characters >= count && (!utf8 || (byte & 0xc0) !== 0x80)) {
          // An incomplete character at the count ends where the next one starts.
          decodeRun(index);
          restoreUnused(input, chunk.subarray(index));
          return finish(true);
        }
        if (escapeNext) {
          escapeNext = false;
          run = index + 1;
          // A backslash-newline joins the next line to the record.
          if (byte === NEWLINE) continue;
          if (byte < 0x80) {
            // An ASCII byte cannot continue a character, so pending bytes end here.
            push(decoder.decode());
            escaped.add(length);
            push(String.fromCharCode(byte));
          } else {
            run = index;
          }
          if (counted(index, byte)) return finish(true);
          continue;
        }
        if (!options.raw && byte === BACKSLASH) {
          decodeRun(index);
          escapeNext = true;
          continue;
        }
        if (!ordinaryDelimiter && byte === options.delimiter) {
          decodeRun(index);
          restoreUnused(input, chunk.subarray(index + 1));
          return finish(true);
        }
        // Bash drops NUL bytes, which a shell variable cannot hold.
        if (byte === 0) {
          decodeRun(index);
          run = index + 1;
          continue;
        }
        if (counted(index, byte)) return finish(true);
      }
      if (!escapeNext) decodeRun(chunk.length);
      if (length > reserved) {
        const next = context.fs.retained.retain(length, "read record");
        release();
        release = next;
        reserved = length;
      }
    }
    return finish(false);
  } finally {
    release();
  }

  function finish(complete: boolean): ReadRecord {
    push(decoder.decode());
    return { text: pieces.join(""), escaped, complete };
  }
}

/** POSIX field splitting for `read`, as Bash applies it, with escaped characters protected. */
function assignments(
  record: ReadRecord,
  options: ReadOptions,
  ifs: string,
): Array<readonly [string, string]> {
  if (options.names.length === 0) return [["REPLY", record.text]];
  const [first, ...rest] = options.names;
  if (first === undefined) return [];
  if (options.exact !== null) {
    return [[first, record.text], ...rest.map((name) => [name, ""] as const)];
  }
  const { text, escaped } = record;
  const isIfs = (at: number): boolean => !escaped.has(at) && ifs.includes(text.charAt(at));
  const isWhite = (at: number): boolean => isIfs(at) && DEFAULT_IFS.includes(text.charAt(at));
  const skipWhite = (from: number): number => {
    let at = from;
    while (at < text.length && isWhite(at)) at++;
    return at;
  };
  /** After a field: white space, at most one other delimiter, white space. */
  const skipDelimiter = (from: number): number => {
    let at = skipWhite(from);
    if (at < text.length && isIfs(at) && !isWhite(at)) at = skipWhite(at + 1);
    return at;
  };
  const values: Array<readonly [string, string]> = [];
  let at = skipWhite(0);
  for (const [index, name] of options.names.entries()) {
    if (index < options.names.length - 1) {
      const start = at;
      while (at < text.length && !isIfs(at)) at++;
      values.push([name, text.slice(start, at)]);
      at = skipDelimiter(at);
      continue;
    }
    // The last name takes the rest, unless the rest is exactly one field.
    let end = at;
    while (end < text.length && !isIfs(end)) end++;
    if (skipDelimiter(end) >= text.length) {
      values.push([name, text.slice(at, end)]);
      break;
    }
    let trimmed = text.length;
    while (trimmed > at && isWhite(trimmed - 1)) trimmed--;
    values.push([name, text.slice(at, trimmed)]);
  }
  return values;
}
