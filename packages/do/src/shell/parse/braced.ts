// `${…}`: a name, `${#NAME}`, and the operators after a name. The word
// scanners are passed in by `word.ts`, which reads every word, so this file
// needs no import back.

import {
  type CaseOperator,
  type ParameterOperation,
  type ParameterOperator,
  type ReplaceOperator,
  ShellSyntaxError,
  type TrimOperator,
  type WordPart,
} from "./ast.js";
import type { Nest } from "./nesting.js";

export interface WordScan {
  readonly parts: WordPart[];
  readonly end: number;
}

/** The scanners an operator's words are read with. */
export interface Scanners {
  /**
   * Unquoted text up to an unquoted character of `stops`, not consumed. A
   * `pattern` word does not split, so a bracket class in it may hold a blank.
   */
  word(source: string, start: number, nest: Nest, stops: string, pattern: boolean): WordScan;
  /** The word of a double-quoted `${NAME:-word}`, up to its `}`. */
  operand(source: string, start: number, nest: Nest): WordScan;
  /** Arithmetic text up to a `:` (with `colon`) or a `}`, not consumed. */
  arithmetic(source: string, start: number, nest: Nest, colon: boolean): WordScan;
}

const DEFAULTS: ReadonlyArray<ParameterOperator> = [":-", ":+", ":=", ":?", "-", "+", "=", "?"];
const TRIMS: ReadonlyArray<TrimOperator> = ["##", "#", "%%", "%"];
const REPLACES: ReadonlyArray<ReplaceOperator> = ["//", "/#", "/%", "/"];
const CASES: ReadonlyArray<CaseOperator> = ["^^", "^", ",,", ","];

const IDENTIFIER_START = /[A-Za-z_]/;
const IDENTIFIER_CONTINUE = /[A-Za-z0-9_]/;

export function readBraced(
  source: string,
  start: number,
  quoted: boolean,
  nest: Nest,
  scanners: Scanners,
): { readonly part: WordPart; readonly end: number } {
  let index = start + 2;
  // `$?`, `$#`, `$@`, and `$*` take no operator here; positional ones do.
  const special = source.charAt(index);
  if ("?#@*".includes(special) && source.charAt(index + 1) === "}") {
    return { part: { kind: "Parameter", name: special, quoted }, end: index + 2 };
  }
  if (special === "#") {
    const name = nameAt(source, index + 1);
    if (name !== null) refuseComputed(name, start);
    if (name !== null && source.charAt(index + 1 + name.length) === "}") {
      return {
        part: { kind: "ParameterLength", name, quoted },
        end: index + name.length + 2,
      };
    }
    throw unsupported(source, start, "parameter expansion");
  }
  if ("?@*".includes(special)) throw unsupported(source, start, "parameter expansion operator");
  const name = nameAt(source, index);
  if (name === null) throw unsupported(source, start, "parameter expansion");
  refuseComputed(name, start);
  index += name.length;
  if (source.charAt(index) === "}") {
    return { part: { kind: "Parameter", name, quoted }, end: index + 1 };
  }

  const inner = nest.enter(start);
  const base = { kind: "ParameterOperation", name, quoted, offset: start } as const;
  const close = (part: ParameterOperation, end: number) => {
    if (source.charAt(end) !== "}") {
      throw new ShellSyntaxError("parameter expansion", "unterminated parameter expansion", start);
    }
    return { part, end: end + 1 };
  };
  const pattern = (from: number, stops = "}") => scanners.word(source, from, inner, stops, true);

  const defaulted = DEFAULTS.find((candidate) => source.startsWith(candidate, index));
  if (defaulted !== undefined) {
    const from = index + defaulted.length;
    const scan = quoted
      ? scanners.operand(source, from, inner)
      : scanners.word(source, from, inner, "}", false);
    return close({ ...base, operator: defaulted, word: scan.parts }, scan.end);
  }
  if (source.charAt(index) === ":") {
    const offset = scanners.arithmetic(source, index + 1, inner, true);
    if (offset.parts.length === 0 && source.charAt(offset.end) === "}") {
      // Bash fails `${NAME:}` when it expands; it is refused here when read.
      throw new ShellSyntaxError("parameter expansion", `\${${name}:}: bad substitution`, start);
    }
    if (source.charAt(offset.end) !== ":") {
      return close({ ...base, operator: ":", word: offset.parts, length: null }, offset.end);
    }
    const length = scanners.arithmetic(source, offset.end + 1, inner, false);
    return close({ ...base, operator: ":", word: offset.parts, length: length.parts }, length.end);
  }
  const trim = TRIMS.find((candidate) => source.startsWith(candidate, index));
  if (trim !== undefined) {
    const scan = pattern(index + trim.length);
    return close({ ...base, operator: trim, word: scan.parts }, scan.end);
  }
  const replace = REPLACES.find((candidate) => source.startsWith(candidate, index));
  if (replace !== undefined) {
    let from = index + replace.length;
    // Bash takes a `/` right after `/` or `//` as the pattern's first character.
    const slash = (replace === "/" || replace === "//") && source.charAt(from) === "/";
    if (slash) from++;
    const scan = pattern(from, "/}");
    const word: WordPart[] = slash ? [{ kind: "Literal", value: "/" }, ...scan.parts] : scan.parts;
    if (source.charAt(scan.end) !== "/") {
      return close({ ...base, operator: replace, word, replacement: null }, scan.end);
    }
    const replacement = pattern(scan.end + 1);
    return close(
      { ...base, operator: replace, word, replacement: replacement.parts },
      replacement.end,
    );
  }
  const changeCase = CASES.find((candidate) => source.startsWith(candidate, index));
  if (changeCase !== undefined) {
    const scan = pattern(index + changeCase.length);
    return close({ ...base, operator: changeCase, word: scan.parts }, scan.end);
  }
  throw unsupported(source, start, "parameter expansion operator");
}

/** Variables bash computes on every read; they would silently expand empty here. */
const COMPUTED = new Set([
  "RANDOM",
  "SRANDOM",
  "LINENO",
  "PPID",
  "BASHPID",
  "SECONDS",
  "EPOCHSECONDS",
  "EPOCHREALTIME",
  "HISTCMD",
  "BASH_COMMAND",
  "BASH_SUBSHELL",
  // Arrays Bash fills on every call; their first element would read as empty.
  "FUNCNAME",
  "BASH_SOURCE",
  "BASH_LINENO",
]);

export function isComputed(name: string): boolean {
  return COMPUTED.has(name);
}

export function refuseComputed(name: string, start: number): void {
  if (!COMPUTED.has(name)) return;
  throw new ShellSyntaxError(
    "parameter expansion",
    `parameter expansion for $${name} is not supported: bash computes it`,
    start,
  );
}

function unsupported(source: string, start: number, construct: string): ShellSyntaxError {
  const close = source.indexOf("}", start + 2);
  if (close === -1) {
    return new ShellSyntaxError("parameter expansion", "unterminated parameter expansion", start);
  }
  const body = source.slice(start + 2, close);
  const message =
    construct === "parameter expansion operator"
      ? `parameter expansion operator in \${${body}} is not supported`
      : `parameter \${${body}} is not supported`;
  return new ShellSyntaxError(construct, message, start);
}

/** A variable name, or a positional parameter's number; `0` and leading zeros are refused. */
function nameAt(source: string, start: number): string | null {
  const digits = /^[1-9][0-9]*/.exec(source.slice(start, start + 20))?.[0];
  return digits ?? identifierAt(source, start);
}

export function identifierAt(source: string, start: number): string | null {
  if (!IDENTIFIER_START.test(source.charAt(start))) return null;
  let end = start + 1;
  while (IDENTIFIER_CONTINUE.test(source.charAt(end))) end++;
  return source.slice(start, end);
}
