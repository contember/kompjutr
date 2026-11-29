// The `${NAME…}` operators that rewrite a value: trim a prefix or suffix,
// replace a match, take a substring, change case. Under a UTF-8 locale Bash
// counts and matches characters; under any other it works on bytes. Text is
// therefore held as a string of units, one JavaScript character per byte or
// per code point, and a byte result that splits a character is refused,
// because a JavaScript string cannot hold it.

import type { CaseOperator, ReplaceOperator, TrimOperator } from "../../parse/ast.js";
import { ShellSyntaxError } from "../../parse/ast.js";
import { fnmatchSource } from "../glob.js";
import { ExpansionFailure } from "./failure.js";

const encoder = new TextEncoder();
const strictDecoder = new TextDecoder("utf-8", { fatal: true });

/** Text in units: `bounds` holds the offset of each unit in `text`, and its end. */
export class Units {
  private constructor(
    readonly text: string,
    readonly bounds: readonly number[],
    private readonly bytes: boolean,
  ) {}

  static of(value: string, utf8: boolean): Units {
    const text = utf8 ? value : encodeBytes(value);
    const bounds: number[] = [];
    if (utf8) {
      let offset = 0;
      for (const character of text) {
        bounds.push(offset);
        offset += character.length;
      }
    } else {
      for (let offset = 0; offset < text.length; offset++) bounds.push(offset);
    }
    bounds.push(text.length);
    return new Units(text, bounds, !utf8);
  }

  get count(): number {
    return this.bounds.length - 1;
  }

  /** Units `from` to `to`, in unit form. */
  slice(from: number, to: number): string {
    return this.text.slice(this.bounds[from] ?? 0, this.bounds[to] ?? this.text.length);
  }

  /** Text from outside, such as a pattern or a replacement, in unit form. */
  encode(value: string): string {
    return this.bytes ? encodeBytes(value) : value;
  }

  /** A unit-form result back to a string. */
  decode(units: string): string {
    if (!this.bytes) return units;
    const bytes = Uint8Array.from(units, (unit) => unit.charCodeAt(0));
    try {
      return strictDecoder.decode(bytes);
    } catch {
      throw new ShellSyntaxError(
        "parameter expansion",
        "a parameter expansion that splits a multi-byte character outside a UTF-8 locale is not supported",
        0,
      );
    }
  }
}

function encodeBytes(value: string): string {
  let text = "";
  for (const byte of encoder.encode(value)) text += String.fromCharCode(byte);
  return text;
}

function compile(
  pattern: string,
  lazy: boolean,
  prefix: string,
  suffix: string,
  flags = "",
): RegExp {
  return new RegExp(`${prefix}(?:${fnmatchSource(pattern, lazy)})${suffix}`, `su${flags}`);
}

/** Whether all of `value` matches `pattern`, as `case` matches. */
export function matchesPattern(value: string, pattern: string, utf8: boolean): boolean {
  const units = Units.of(value, utf8);
  return compile(units.encode(pattern), false, "^", "$").test(units.text);
}

/** `${NAME#pattern}` and its siblings; `pattern` is in unit form. */
export function trim(units: Units, pattern: string, operator: TrimOperator): string {
  const text = units.text;
  if (operator === "#" || operator === "##") {
    const match = compile(pattern, operator === "#", "^", "").exec(text);
    return units.decode(match === null ? text : text.slice(match[0].length));
  }
  if (operator === "%%") {
    const match = compile(pattern, false, startOnly(pattern), "$").exec(text);
    return units.decode(match === null ? text : text.slice(0, match.index));
  }
  // The shortest suffix starts at the last unit where the pattern matches to the end.
  const sticky = compile(pattern, false, "", "$", "y");
  for (let unit = units.count; unit >= 0; unit--) {
    const at = units.bounds[unit] ?? 0;
    sticky.lastIndex = at;
    if (sticky.test(text)) return units.decode(text.slice(0, at));
  }
  return units.decode(text);
}

/** A replacement piece: unit-form text, or the matched text where `&` stood. */
export type ReplacementPiece = string | { readonly match: true };

/**
 * `${NAME/pattern/string}` and its siblings. A match is leftmost and longest;
 * an empty match inserts the replacement and moves one unit on, and nothing
 * is matched at the end of a non-empty value, as in Bash.
 */
export function replace(
  units: Units,
  pattern: string,
  operator: ReplaceOperator,
  replacement: readonly ReplacementPiece[],
): string {
  const text = units.text;
  const render = (matched: string): string => {
    let out = "";
    for (const piece of replacement) out += typeof piece === "string" ? piece : matched;
    return out;
  };
  if (pattern === "" && (operator === "/" || operator === "//")) return units.decode(text);
  if (operator === "/#" || operator === "/%") {
    const anchor = operator === "/#" ? "^" : startOnly(pattern);
    const match = compile(pattern, false, anchor, operator === "/%" ? "$" : "").exec(text);
    if (match === null) return units.decode(text);
    const end = match.index + match[0].length;
    return units.decode(text.slice(0, match.index) + render(match[0]) + text.slice(end));
  }
  const leadingStar = pattern.startsWith("*");
  const search = compile(pattern, false, "", "", leadingStar ? "y" : "g");
  if (text === "") return units.decode(search.test("") ? render("") : "");
  let out = "";
  let position = 0;
  while (position < text.length) {
    // A pattern led by `*` that matches anywhere matches from here: try only here.
    search.lastIndex = position;
    const match = search.exec(text);
    if (match === null || match.index >= text.length) break;
    out += text.slice(position, match.index) + render(match[0]);
    position = match.index + match[0].length;
    if (match[0] === "") {
      const next = nextBound(units, position);
      out += text.slice(position, next);
      position = next;
    }
    if (operator === "/") break;
  }
  return units.decode(out + text.slice(position));
}

/**
 * A pattern led by `*` that matches a suffix anywhere also matches from the
 * start, so an unanchored search, which retries every start, is not needed.
 */
function startOnly(pattern: string): string {
  return pattern.startsWith("*") ? "^" : "";
}

function nextBound(units: Units, offset: number): number {
  for (const bound of units.bounds) if (bound > offset) return bound;
  return units.text.length;
}

/**
 * `${NAME:offset:length}`. A negative offset counts from the end; a negative
 * length is an end counted from the end, and one before the offset fails.
 */
export function substring(
  units: Units,
  offset: bigint,
  length: { readonly value: bigint; readonly text: string } | null,
): string {
  const count = BigInt(units.count);
  const start = offset < 0n ? count + offset : offset;
  if (start < 0n || start > count) return "";
  let end = count;
  if (length !== null) {
    end = length.value < 0n ? count + length.value : start + length.value;
    if (end < start) {
      if (length.value < 0n) {
        throw new ExpansionFailure(`${length.text}: substring expression < 0`, 1);
      }
      end = start;
    }
    if (end > count) end = count;
  }
  return units.decode(units.slice(Number(start), Number(end)));
}

/** `${NAME^pattern}` and its siblings; an empty pattern matches every character. */
export function changeCase(
  units: Units,
  pattern: string,
  operator: CaseOperator,
  utf8: boolean,
): string {
  const matcher = compile(pattern === "" ? "?" : pattern, false, "^", "$");
  const upper = operator === "^" || operator === "^^";
  const every = operator === "^^" || operator === ",,";
  let out = "";
  for (let unit = 0; unit < units.count; unit++) {
    const character = units.slice(unit, unit + 1);
    const convert = (every || unit === 0) && matcher.test(character);
    out += convert ? convertCase(character, upper, utf8) : character;
  }
  return units.decode(out);
}

/** C's `toupper`: ASCII only outside a UTF-8 locale, and one character to one. */
function convertCase(character: string, upper: boolean, utf8: boolean): string {
  if (!utf8 && character.charCodeAt(0) > 0x7f) return character;
  const [first, ...rest] = Array.from(upper ? character.toUpperCase() : character.toLowerCase());
  // `İ` lowers to `i` plus a combining dot, which `towlower` drops; `ß` stays.
  if (first === undefined || !rest.every((mark) => /^\p{M}$/u.test(mark))) return character;
  return first;
}
