// `$'…'`: the quoted text with Bash's backslash escapes decoded. Bash writes
// an escape above `\x7f` as one raw byte, which a JavaScript string cannot
// hold, and decodes `\u` above it only under a UTF-8 locale, which the parser
// cannot know; both are refused.

import { ShellSyntaxError } from "./ast.js";

const SIMPLE: Readonly<Record<string, string>> = {
  a: "\x07",
  b: "\b",
  e: "\x1b",
  E: "\x1b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
  "\\": "\\",
  "'": "'",
  '"': '"',
  "?": "?",
};

const OCTAL = /^[0-7]{1,3}/;
const HEX = /^[0-9A-Fa-f]{1,2}/;
const UNICODE_SHORT = /^[0-9A-Fa-f]{1,4}/;
const UNICODE_LONG = /^[0-9A-Fa-f]{1,8}/;

/** Decodes the text after `$'` at `start`; `end` is past the closing quote. */
export function readAnsiC(
  source: string,
  start: number,
): { readonly value: string; readonly end: number } {
  let value = "";
  let index = start;
  while (index < source.length) {
    const char = source.charAt(index);
    if (char === "'") return { value: truncateAtNul(value), end: index + 1 };
    if (char !== "\\") {
      value += char;
      index++;
      continue;
    }
    const decoded = decodeEscape(source, index);
    value += decoded.text;
    index = decoded.end;
  }
  throw new ShellSyntaxError("ANSI-C quoting", "unterminated ANSI-C quote ($'…')", start - 2);
}

function decodeEscape(source: string, at: number): { text: string; end: number } {
  const letter = source.charAt(at + 1);
  const simple = SIMPLE[letter];
  if (simple !== undefined) return { text: simple, end: at + 2 };
  const rest = source.slice(at + 2, at + 10);
  if (/[0-7]/.test(letter)) {
    const digits = OCTAL.exec(source.slice(at + 1, at + 4))?.[0] ?? letter;
    return { text: byte(Number.parseInt(digits, 8) & 0xff, at), end: at + 1 + digits.length };
  }
  if (letter === "x") {
    const digits = HEX.exec(rest)?.[0];
    if (digits === undefined) return { text: "\\x", end: at + 2 };
    return { text: byte(Number.parseInt(digits, 16), at), end: at + 2 + digits.length };
  }
  if (letter === "u" || letter === "U") {
    const digits = (letter === "u" ? UNICODE_SHORT : UNICODE_LONG).exec(rest)?.[0];
    if (digits === undefined) return { text: `\\${letter}`, end: at + 2 };
    return { text: character(Number.parseInt(digits, 16), at), end: at + 2 + digits.length };
  }
  if (letter === "c") {
    let target = source.charAt(at + 2);
    // Bash keeps a `\c` with nothing before the closing quote as text.
    if (target === "'" || target === "") return { text: "\\c", end: at + 2 };
    let end = at + 3;
    // Bash reads `\c\\` as control-backslash, consuming both backslashes.
    if (target === "\\" && source.charAt(at + 3) === "\\") end++;
    if (target.charCodeAt(0) > 0x7f) {
      throw refused("a `\\c` escape needs an ASCII character", at);
    }
    target =
      target === "?" ? "\x7f" : String.fromCharCode(target.toUpperCase().charCodeAt(0) & 0x1f);
    return { text: target, end };
  }
  // Any other escape keeps its backslash.
  return { text: `\\${letter}`, end: letter === "" ? at + 1 : at + 2 };
}

function byte(value: number, at: number): string {
  if (value > 0x7f) throw refused("an escape for a byte above \\x7f is not supported", at);
  return String.fromCharCode(value);
}

function character(value: number, at: number): string {
  if (value > 0x7f) throw refused("a `\\u` or `\\U` escape above \\x7f is not supported", at);
  return String.fromCharCode(value);
}

/** Bash's strings end at a NUL, so `$'a\0b'` is `a`. */
function truncateAtNul(value: string): string {
  const nul = value.indexOf("\0");
  return nul === -1 ? value : value.slice(0, nul);
}

function refused(message: string, at: number): ShellSyntaxError {
  return new ShellSyntaxError("ANSI-C quoting", `$'…': ${message}`, at);
}
