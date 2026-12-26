// `read`: one record from the stage's stdin, split on IFS into names.
//
// The pipeline borrows stdin for `read` in exact mode, so the bytes after the
// delimiter go back to the shared cursor for the next reader over a pipe too,
// as Bash gets by reading a pipe one byte at a time. The record held while the
// delimiter is sought is reserved against the retained budget, so a record
// too large fails the run instead of being cut (ADR-0027). `IFS` comes only
// from a prefix assignment: Bash ignores one inherited from the environment.

import type { CommandContext } from "../context.js";
import { strerror } from "../errno.js";
import { utf8Locale } from "../expansion/segments.js";
import { isFilesystemError } from "../redirections.js";
import {
  type BuiltinOutcome,
  changesIfs,
  done,
  IDENTIFIER,
  located,
  refuse,
  type ShellBuiltin,
} from "./builtin-kit.js";
import { type ReadRecord, readRecord } from "./read-record.js";

const DEFAULT_IFS = " \t\n";
const ENCODER = new TextEncoder();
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

export function readBuiltin(prefixIfs: string | undefined): ShellBuiltin {
  return async (context, frame) => {
    const parsed = parseOptions(context);
    if ("result" in parsed) return parsed;
    const utf8 = utf8Locale(frame.shell.parameters());
    const ifs = prefixIfs ?? DEFAULT_IFS;
    // Only a split record needs to know which delimiters an escape protected.
    const splits = parsed.exact === null && parsed.names.length > 0;
    let record: ReadRecord;
    try {
      record = await readRecord(
        context,
        {
          raw: parsed.raw,
          delimiter: parsed.delimiter,
          count: parsed.exact ?? parsed.limit,
          ordinaryDelimiter: parsed.exact !== null,
          protect: new Set(splits ? [...ENCODER.encode(ifs)].filter((byte) => byte < 0x80) : []),
        },
        utf8,
      );
    } catch (error) {
      // Any other failure must not pass for the end of the input.
      if (!isFilesystemError(error) || error.code !== "EISDIR") throw error;
      located(context, `read: read error: 0: ${strerror(error)}`);
      return done(1);
    }
    const variables = frame.shell.variables;
    const values = assignments(record, parsed, ifs);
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
  const isIfs = (at: number): boolean => escaped?.[at] !== 1 && ifs.includes(text.charAt(at));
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
