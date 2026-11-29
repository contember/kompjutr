// Bash's printf format language: literal text with backslash escapes, and
// `%[flags][width][.precision][length]conversion` directives. Parsed once,
// before any output, so a refused form writes nothing.

import { encode } from "../../exec/bytes.js";
import type { ConversionFlags } from "../cformat.js";
import { UsageError } from "../flags.js";

export type Conversion =
  | "d"
  | "i"
  | "o"
  | "u"
  | "x"
  | "X"
  | "f"
  | "F"
  | "e"
  | "E"
  | "g"
  | "G"
  | "c"
  | "s"
  | "b";

export type FormatToken =
  | { readonly kind: "bytes"; readonly bytes: Uint8Array }
  /** A `\x` with no hex digit: Bash warns and writes it literally. */
  | { readonly kind: "badEscape"; readonly bytes: Uint8Array }
  | {
      readonly kind: "conversion";
      readonly conversion: Conversion;
      readonly flags: ConversionFlags;
      readonly width: number | "argument" | null;
      readonly precision: number | "argument" | null;
    }
  | { readonly kind: "invalid"; readonly character: string }
  | { readonly kind: "missing" };

const CONVERSIONS = new Set<string>("diouxXfFeEgGcsb");
const SIMPLE_ESCAPES = new Map<string, number>([
  ["a", 7],
  ["b", 8],
  ["e", 27],
  ["E", 27],
  ["f", 12],
  ["n", 10],
  ["r", 13],
  ["t", 9],
  ["v", 11],
  ["\\", 92],
]);
const OCTAL = /^[0-7]$/;
const HEX = /^[0-9A-Fa-f]$/;

export function parseFormat(format: string): FormatToken[] {
  const tokens: FormatToken[] = [];
  let literal: number[] = [];
  const flush = (): void => {
    if (literal.length === 0) return;
    tokens.push({ kind: "bytes", bytes: Uint8Array.from(literal) });
    literal = [];
  };

  let index = 0;
  while (index < format.length) {
    const char = format.charAt(index);
    if (char === "\\") {
      const sequence = readEscape(format, index, "format");
      if (sequence.kind === "badEscape") {
        flush();
        tokens.push(sequence);
      } else if (sequence.kind === "bytes") literal.push(...sequence.bytes);
      index = sequence.end;
      continue;
    }
    if (char !== "%") {
      const point = format.codePointAt(index) ?? 0;
      const text = String.fromCodePoint(point);
      literal.push(...encode(text));
      index += text.length;
      continue;
    }
    if (format.charAt(index + 1) === "%") {
      literal.push(37);
      index += 2;
      continue;
    }
    flush();
    const directive = readDirective(format, index + 1);
    tokens.push(directive.token);
    index = directive.end;
    // Bash stops at a directive it cannot use; nothing after it is written.
    if (directive.token.kind === "invalid" || directive.token.kind === "missing") return tokens;
  }
  flush();
  return tokens;
}

function readDirective(format: string, start: number): { token: FormatToken; end: number } {
  let index = start;
  const flags = { minus: false, plus: false, space: false, alternate: false, zero: false };
  for (;;) {
    const char = format.charAt(index);
    if (char === "-") flags.minus = true;
    else if (char === "+") flags.plus = true;
    else if (char === " ") flags.space = true;
    else if (char === "#") flags.alternate = true;
    else if (char === "0") flags.zero = true;
    // `'` groups thousands, which the C locale does not.
    else if (char !== "'") break;
    index++;
  }
  let width: number | "argument" | null = null;
  if (format.charAt(index) === "*") {
    width = "argument";
    index++;
  } else {
    const digits = /^[0-9]+/.exec(format.slice(index))?.[0] ?? "";
    if (digits !== "") width = Number(digits);
    index += digits.length;
  }
  let precision: number | "argument" | null = null;
  if (format.charAt(index) === ".") {
    index++;
    if (format.charAt(index) === "*") {
      precision = "argument";
      index++;
    } else {
      const digits = /^[0-9]*/.exec(format.slice(index))?.[0] ?? "";
      precision = digits === "" ? 0 : Number(digits);
      index += digits.length;
    }
  }
  // Length modifiers are accepted and ignored, as Bash does.
  while ("hlLjzt".includes(format.charAt(index)) && format.charAt(index) !== "") index++;

  const conversion = format.charAt(index);
  if (conversion === "") return { token: { kind: "missing" }, end: index };
  if (conversion === "a" || conversion === "A" || conversion === "q" || conversion === "Q") {
    throw new UsageError(`%${conversion} is not supported`);
  }
  if (conversion === "(") throw new UsageError("%(...)T is not supported");
  if (!isConversion(conversion)) {
    return { token: { kind: "invalid", character: conversion }, end: index + 1 };
  }
  return { token: { kind: "conversion", conversion, flags, width, precision }, end: index + 1 };
}

function isConversion(value: string): value is Conversion {
  return CONVERSIONS.has(value);
}

export type Escape =
  | { readonly kind: "bytes"; readonly bytes: Uint8Array; readonly end: number }
  | { readonly kind: "badEscape"; readonly bytes: Uint8Array; readonly end: number }
  /** `\c` in a `%b` argument: no further output at all. */
  | { readonly kind: "stop"; readonly end: number };

/**
 * One escape at `text[index] === "\\"`. The format takes `\NNN` (one to three
 * octal digits) and `\"`, `\'`, `\?`; a `%b` argument takes `\0NNN` and `\NNN`
 * (three digits after a leading 0) and `\c`. An unknown escape stays literal.
 */
export function readEscape(text: string, index: number, context: "format" | "argument"): Escape {
  const next = text.charAt(index + 1);
  if (next === "") return { kind: "bytes", bytes: Uint8Array.of(92), end: index + 1 };
  const simple = SIMPLE_ESCAPES.get(next);
  if (simple !== undefined) return { kind: "bytes", bytes: Uint8Array.of(simple), end: index + 2 };
  if (context === "format" && (next === '"' || next === "'" || next === "?")) {
    return { kind: "bytes", bytes: Uint8Array.of(next.charCodeAt(0)), end: index + 2 };
  }
  if (context === "argument" && next === "c") return { kind: "stop", end: index + 2 };
  if (OCTAL.test(next)) {
    let start = index + 1;
    // In a `%b` argument a leading 0 does not count toward the three digits.
    if (context === "argument" && next === "0") start++;
    let end = start;
    while (end < start + 3 && OCTAL.test(text.charAt(end))) end++;
    const value = end === start ? 0 : Number.parseInt(text.slice(start, end), 8) & 0xff;
    return { kind: "bytes", bytes: Uint8Array.of(value), end };
  }
  if (next === "x") {
    let end = index + 2;
    while (end < index + 4 && HEX.test(text.charAt(end))) end++;
    if (end === index + 2) return { kind: "badEscape", bytes: encode("\\x"), end };
    return {
      kind: "bytes",
      bytes: Uint8Array.of(Number.parseInt(text.slice(index + 2, end), 16)),
      end,
    };
  }
  if (next === "u" || next === "U") {
    throw new UsageError(`escape \\${next} is not supported`);
  }
  return { kind: "bytes", bytes: encode(`\\${next}`), end: index + 2 };
}
