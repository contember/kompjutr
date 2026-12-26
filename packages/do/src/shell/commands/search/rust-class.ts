// The classes and escapes of Rust's `regex`, written as JS classes under the `v` flag.

import { PatternError, POSIX_CLASSES } from "./pattern-kit.js";

/** `\w` as Rust has it, letters of every script included. */
export const WORD = "[\\p{Alphabetic}\\p{M}\\p{Nd}\\p{Pc}\\p{Join_Control}]";

export interface Letters {
  any: boolean;
  uppercase: boolean;
}

/** The pattern being read; `at` is the character that comes next. */
export interface RustScanner {
  readonly pattern: string;
  readonly verbose: boolean;
  at: number;
  /** Hears of each character the pattern names. */
  saw(point: number): void;
  /** Refuses a character that no match can hold. */
  require(point: number): void;
  skipSpace(): void;
  /** Reads a group or class one level deeper, up to ripgrep's limit. */
  nested(read: () => string): string;
}

const CLASSES: ReadonlyMap<string, string> = new Map([
  ["d", "\\p{Nd}"],
  ["D", "\\P{Nd}"],
  ["s", "\\p{White_Space}"],
  ["S", "\\P{White_Space}"],
  ["w", WORD],
  ["W", WORD.replace("[", "[^")],
]);

const CONTROLS: ReadonlyMap<string, number> = new Map([
  ["a", 0x07],
  ["f", 0x0c],
  ["t", 0x09],
  ["n", 0x0a],
  ["r", 0x0d],
  ["v", 0x0b],
]);

/** The letter or sign behind a backslash: the source of a class, or one character. */
export function classEscape(kind: string): string | number {
  const named = CLASSES.get(kind) ?? CONTROLS.get(kind);
  if (named !== undefined) return named;
  if (!/^[\x20-\x7e]$/.test(kind) || /[0-9A-Za-z<>]/.test(kind)) {
    throw new PatternError("escape", `unrecognized escape sequence \\${kind}`);
  }
  return codePointAt(kind, 0);
}

export function codePointAt(text: string, at: number): number {
  const point = text.codePointAt(at) ?? 0;
  if (point >= 0xd800 && point <= 0xdfff) {
    throw new PatternError("pattern", "the pattern is not valid UTF-8");
  }
  return point;
}

/** A character that stands for itself, in a class or outside. */
export function escaped(point: number): string {
  const char = String.fromCodePoint(point);
  return /^[0-9A-Za-z]$/.test(char) ? char : `\\u{${point.toString(16)}}`;
}

const HEX_WIDTH: ReadonlyMap<string, number> = new Map([
  ["x", 2],
  ["u", 4],
  ["U", 8],
]);

/** `\xHH`, `\uHHHH`, `\UHHHHHHHH` and their `{H…}` forms. */
export function readHex(scanner: RustScanner): number {
  const kind = scanner.pattern.charAt(scanner.at + 1);
  const rest = scanner.pattern.slice(scanner.at + 2);
  const braced = /^\{([^}]*)\}/.exec(rest);
  const width = HEX_WIDTH.get(kind) ?? 0;
  const digits = braced?.[1] ?? rest.slice(0, width);
  const point = Number.parseInt(digits, 16);
  const isWritten = /^[0-9A-Fa-f]+$/.test(digits) && (braced !== null || digits.length === width);
  if (!isWritten || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) {
    const text = `\\${kind}${braced?.[0] ?? digits}`;
    throw new PatternError("escape", `invalid hexadecimal escape in pattern: ${text}`);
  }
  scanner.at += 2 + (braced?.[0].length ?? width);
  return point;
}

/** `\pL`, `\p{Greek}`, `\p{sc=Greek}`, `\P{…}`, `\p{^…}`; Rust reads the names loosely. */
export function readProperty(scanner: RustScanner): string {
  const [text, kind, inBraces, letter] =
    /^\\([pP])(?:\{([^}]*)\}|([^{]))/u.exec(scanner.pattern.slice(scanner.at)) ?? [];
  if (text === undefined) throw new PatternError("escape", "incomplete Unicode class");
  scanner.at += text.length;
  const body = inBraces ?? letter ?? "";
  const isNegated = (kind === "P") !== body.startsWith("^");
  const [left = "", right] = body.replace(/^\^/, "").split("=", 2);
  const name = (right ?? left).trim().replace(/[\s-]+/g, "_");
  const titled = name.toLowerCase().replace(/(?:^|_)[a-z]/g, (start) => start.toUpperCase());
  const spellings = [name, titled, name.toUpperCase()];
  const candidates =
    right === undefined
      ? [...spellings, ...spellings.map((spelling) => `Script=${spelling}`)]
      : spellings.map((spelling) => `${left.trim()}=${spelling}`);
  for (const candidate of candidates) {
    const source = `\\${isNegated ? "P" : "p"}{${candidate}}`;
    try {
      new RegExp(source, "u");
      return source;
    } catch {
      // Not a name JS knows; the next spelling may be.
    }
  }
  throw new PatternError("character class", `Unicode property not found: ${text}`);
}

/** Rust's names of ASCII classes; GNU grep has no `ascii`. */
const ASCII_CLASSES: ReadonlyMap<string, string> = new Map([
  ...POSIX_CLASSES,
  ["ascii", "\\x00-\\x7f"],
]);

/** `~~` has no JS form: it names both sides twice, so a chain of them doubles each time. */
const CLASS_SOURCE_MAX = 8 * 1024;

/** The class at the scanner, from its `[` to its `]`; it may hold classes and set operations. */
export function parseClass(scanner: RustScanner): string {
  return scanner.nested(() => readClass(scanner));
}

function readClass(scanner: RustScanner): string {
  scanner.at++;
  if (scanner.verbose) scanner.skipSpace();
  const isNegated = scanner.pattern.charAt(scanner.at) === "^";
  if (isNegated) scanner.at++;
  let left: string | null = null;
  let operator = "";
  let members = "";
  /** The characters the class names, null once it holds more than single ones. */
  let named: Set<number> | null = new Set();
  const addClass = (source: string): void => {
    members += source;
    named = null;
  };
  const addCharacter = (point: number): void => {
    scanner.saw(point);
    members += escaped(point);
    named?.add(point);
  };

  if (scanner.verbose) scanner.skipSpace();
  while (scanner.pattern.charAt(scanner.at) === "-") {
    addCharacter(0x2d);
    scanner.at++;
  }
  // A `]` that opens a class is literal.
  if (members === "" && scanner.pattern.charAt(scanner.at) === "]") {
    addCharacter(0x5d);
    scanner.at++;
  }
  for (;;) {
    if (scanner.verbose) scanner.skipSpace();
    const char = scanner.pattern.charAt(scanner.at);
    if (char === "") throw new PatternError("character class", "unclosed character class");
    if (char === "]") {
      scanner.at++;
      const [only] = named ?? [];
      if (only !== undefined && named?.size === 1 && !isNegated) scanner.require(only);
      const source = combined(left, operator, `[${members}]`);
      return isNegated ? `[^${source}]` : source;
    }
    const pair = scanner.pattern.slice(scanner.at, scanner.at + 2);
    if (pair === "&&" || pair === "--" || pair === "~~") {
      left = combined(left, operator, `[${members}]`);
      operator = pair;
      members = "";
      named = null;
      scanner.at += 2;
      continue;
    }
    if (char === "[") {
      const posix = /^\[:(\^?)([a-z]+):\]/.exec(scanner.pattern.slice(scanner.at));
      const members = ASCII_CLASSES.get(posix?.[2] ?? "");
      if (posix !== null && members !== undefined) {
        addClass(`[${posix[1]}${members}]`);
        scanner.at += posix[0].length;
      } else addClass(parseClass(scanner));
      continue;
    }
    const first = readMember(scanner);
    if (scanner.verbose) scanner.skipSpace();
    // A `-` before the end, or before another, is no range.
    const range = scanner.verbose ? /^-\s*[^\s\]-]/ : /^-[^\]-]/;
    if (!range.test(scanner.pattern.slice(scanner.at))) {
      if (typeof first === "string") addClass(first);
      else addCharacter(first);
      continue;
    }
    scanner.at++;
    if (scanner.verbose) scanner.skipSpace();
    const last = readMember(scanner);
    if (typeof first === "string" || typeof last === "string" || first > last) {
      throw new PatternError("character class", "invalid character class range");
    }
    if (first === last) {
      addCharacter(first);
      continue;
    }
    scanner.saw(first);
    scanner.saw(last);
    addClass(`${escaped(first)}-${escaped(last)}`);
  }
}

function combined(left: string | null, operator: string, right: string): string {
  if (left === null) return right;
  if (operator !== "~~") return `[${left}${operator}${right}]`;
  if (left.length + right.length > CLASS_SOURCE_MAX) {
    throw new PatternError("character class", "too many `~~` in a character class");
  }
  return `[[${left}--${right}][${right}--${left}]]`;
}

/** One character, or the source of an escape that names several. */
function readMember(scanner: RustScanner): string | number {
  const { pattern, at } = scanner;
  if (pattern.charAt(at) !== "\\") {
    const point = codePointAt(pattern, at);
    scanner.at += String.fromCodePoint(point).length;
    return point;
  }
  const kind = pattern.charAt(at + 1);
  if (kind === "x" || kind === "u" || kind === "U") return readHex(scanner);
  if (kind === "p" || kind === "P") return readProperty(scanner);
  scanner.at += 2;
  return classEscape(kind);
}
