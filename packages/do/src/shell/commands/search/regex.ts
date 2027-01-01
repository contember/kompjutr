// Pattern dialects.
//
// The engine is JS `RegExp`, which is neither POSIX BRE/ERE nor Rust's
// `regex`. Anything that maps mechanically is translated; anything that does
// not is rejected by name. Silently running a pattern that means something
// else is the failure mode this exists to prevent — a `grep '\(a\)'` that
// matched a literal paren would return plausible, wrong output.

import { PatternError, POSIX_CLASSES } from "./pattern-kit.js";
import { WORD } from "./rust-class.js";
import { hasUppercase, setsCase, translateRust } from "./rust-regex.js";

export { PatternError } from "./pattern-kit.js";

/** `rust` is ripgrep's: the grammar of Rust's `regex`. */
export type Dialect = "bre" | "ere" | "rust" | "fixed";

export interface PatternOptions {
  readonly dialect: Dialect;
  readonly ignoreCase: boolean;
  /** `-w`: the match must be bounded by non-word characters. */
  readonly wholeWord: boolean;
  /** `-x`: the match must be the whole line. */
  readonly wholeLine: boolean;
  /** `-U`: a `rust` escape may name a newline. */
  readonly multiline?: boolean;
  /** `-w` counts letters of every script as rg does; GNU grep's C locale has ASCII ones. */
  readonly unicodeWords?: boolean;
}

/** Compile the pattern, or repeated `-e` occurrences as one OR expression. */
export function compilePatternSet(patterns: readonly string[], options: PatternOptions): RegExp {
  const spellsCase = options.dialect === "rust" && patterns.some(setsCase);
  const sources = patterns.map((pattern) => patternSource(pattern, options, spellsCase));
  const [first] = sources;
  if (first === undefined) throw new PatternError("pattern", "at least one pattern is required");
  const source = sources.length === 1 ? first : sources.map((each) => `(?:${each})`).join("|");
  const flags = options.ignoreCase ? "gi" : "g";
  if (options.dialect === "rust") return compiled(source, `${flags}v`);
  try {
    return new RegExp(source, `${flags}u`);
  } catch {
    // The `u` flag rejects some escapes GNU accepts; retry without it before
    // giving up, so a pattern like `\d` in a byte-oriented search still runs.
    return compiled(source, flags);
  }
}

function compiled(source: string, flags: string): RegExp {
  try {
    return new RegExp(source, flags);
  } catch (error) {
    throw new PatternError("pattern", `invalid pattern: ${String(error)}`);
  }
}

function patternSource(pattern: string, options: PatternOptions, spellsCase: boolean): string {
  const source = translated(pattern, options, spellsCase);
  if (options.wholeLine) return `^(?:${source})$`;
  if (!options.wholeWord) return source;
  const word = options.unicodeWords === true ? WORD : "[A-Za-z0-9_]";
  return `(?<!${word})(?:${source})(?!${word})`;
}

function translated(pattern: string, options: PatternOptions, spellsCase: boolean): string {
  const { ignoreCase, multiline = false } = options;
  switch (options.dialect) {
    case "fixed":
      return escapeLiteral(pattern);
    case "bre":
      return translateBre(pattern);
    case "ere":
      return translateEre(pattern);
    case "rust":
      return translateRust(pattern, { ignoreCase, multiline, spellsCase }).source;
  }
}

export interface RecordPattern {
  readonly pattern: RegExp;
  readonly multiline: boolean;
  /** Whether it holds `^` or `$`, for which ripgrep's `-U` also searches the text as one. */
  readonly anchored: boolean;
}

export function compileRecordPattern(pattern: RegExp, multiline: boolean): RecordPattern {
  let source = "";
  let consumesNewline = false;
  let anchored = false;
  for (let index = 0; index < pattern.source.length; ) {
    const char = pattern.source[index];
    if (char === "[" || char === "\\") {
      const end = char === "[" ? classEnd(pattern.source, index) : escapeEnd(pattern.source, index);
      const atom = pattern.source.slice(index, end);
      const newline = new RegExp(atom, pattern.flags.replace(/[gym]/g, "")).exec("\n");
      if (newline?.[0] === "\n") consumesNewline = true;
      source += `(?:(?![\\ud800-\\udfff])${atom})`;
      index = end;
      continue;
    }
    if (char === "^" || char === "$") anchored = true;
    if (char === "^") source += multiline ? "(?<![^\\n])" : "(?<![\\s\\S])";
    else if (char === "$") source += multiline ? "(?![^\\n])" : "(?![\\s\\S])";
    else if (char === ".") source += "[^\\n\\ud800-\\udfff]";
    else {
      source += char;
      if (char === "\n") consumesNewline = true;
    }
    index++;
  }
  return {
    pattern: new RegExp(source, `${pattern.flags.replace(/[gym]/g, "")}g`),
    multiline: multiline && consumesNewline,
    anchored,
  };
}

/** The end of a class in a JS source: only a nested class opens with a bare `[` there. */
function classEnd(source: string, open: number): number {
  let depth = 0;
  for (let index = open; index < source.length; index++) {
    const char = source.charAt(index);
    if (char === "\\") index++;
    else if (char === "[") depth++;
    else if (char === "]" && --depth === 0) return index + 1;
  }
  return source.length;
}

function escapeEnd(source: string, start: number): number {
  const kind = source[start + 1];
  if ((kind === "p" || kind === "P" || kind === "u") && source[start + 2] === "{") {
    return source.indexOf("}", start + 3) + 1;
  }
  if (kind === "u") return start + 6;
  if (kind === "x") return start + 4;
  if (kind === "c") return start + 3;
  return start + 2;
}

function escapeLiteral(value: string): string {
  return value.replace(/[\\^$.|?*+()[\]{}]/g, (match) => `\\${match}`);
}

/**
 * ERE to JS. The grammars agree almost everywhere; the gaps are POSIX
 * character classes, which JS has no syntax for, and the two lookaround
 * forms GNU grep refuses as well.
 */
function translateEre(pattern: string): string {
  reject(pattern);
  return expandPosixClasses(pattern.replace(ERE_ATOM, escapeFirstBracket));
}

/** An escape; a class that starts with `]`; another class; an unclosed `[` with the rest. */
const ERE_ATOM =
  /\\[\s\S]|\[\^?\](?:\[:[a-z]+:\]|[^\]])*\]|\[(?:\[:[a-z]+:\]|\\[\s\S]|[^\]\\])*\]|\[[\s\S]*$/g;

/**
 * POSIX takes a `]` placed first in a class as a member; JS ends the class there.
 * In such a class a backslash before punctuation is a member as well, as in the usual
 * `[]\/$*.^[]`; before a letter or a digit it stays an escape, as in every other class.
 */
function escapeFirstBracket(atom: string): string {
  const first = /^\[\^?(?=\][\s\S])/.exec(atom)?.[0];
  if (first === undefined) return atom;
  const rest = atom
    .slice(first.length + 1)
    .replace(/\\([^0-9A-Za-z])/g, (_pair, next: string) =>
      next === "\\" ? "\\\\" : `\\\\${next}`,
    );
  return `${first}\\]${rest}`;
}

/** Whether `-S` ignores case: the patterns name a character, and none in uppercase. */
export function smartCaseIgnores(patterns: readonly string[], dialect: Dialect): boolean {
  if (dialect !== "rust") return !patterns.some(hasUppercase);
  const options = { ignoreCase: false, multiline: true, spellsCase: false };
  const letters = patterns.map((pattern) => translateRust(pattern, options).letters);
  return letters.some(({ any }) => any) && !letters.some(({ uppercase }) => uppercase);
}

/**
 * BRE to JS. In BRE the operators are backslashed and the bare characters
 * are literal — exactly inverted from JS — so `\(` becomes `(` and `(`
 * becomes `\(`. GNU's `\|`, `\+` and `\?` extensions are honoured because
 * the corpus uses `\|` heavily.
 */
function translateBre(pattern: string): string {
  reject(pattern);
  let out = "";
  let index = 0;
  // GNU anchors `^` at the start of a branch (the pattern, after `\(` or
  // `\|`) and `$` at its end; `*` there, or right after that `^`, is literal.
  let branchStart = true;
  let afterAnchor = false;
  const emit = (text: string, opensBranch = false, anchor = false): void => {
    out += text;
    branchStart = opensBranch;
    afterAnchor = anchor;
  };
  while (index < pattern.length) {
    const char = pattern.charAt(index);

    if (char === "\\") {
      const next = pattern.charAt(index + 1);
      if (next === "") throw new PatternError("escape", "trailing backslash in pattern");
      // Backslashed operators become bare JS operators.
      if ("(){}|+?".includes(next)) emit(next, next === "(" || next === "|");
      else emit(`\\${next}`);
      index += 2;
      continue;
    }

    if (char === "[") {
      const scan = readClass(pattern, index);
      emit(expandPosixClasses(escapeFirstBracket(scan.text)));
      index = scan.end;
      continue;
    }

    // Bare operators are literal in BRE.
    if ("(){}|+?".includes(char)) emit(`\\${char}`);
    else if (char === "*" && (branchStart || afterAnchor)) emit("\\*");
    else if (char === "^") emit(branchStart ? "^" : "\\^", false, branchStart);
    else if (char === "$") {
      const rest = pattern.slice(index + 1);
      emit(rest === "" || rest.startsWith("\\)") || rest.startsWith("\\|") ? "$" : "\\$");
    } else emit(char);
    index++;
  }
  return out;
}

/** Constructs neither POSIX grep nor Rust's regex has. */
function reject(pattern: string): void {
  if (/\(\?[=!<]/.test(pattern)) {
    throw new PatternError(
      "lookaround",
      "lookaround is not supported: neither POSIX grep nor ripgrep has it",
    );
  }
  if (/(^|[^\\])\\[1-9]/.test(pattern)) {
    throw new PatternError(
      "backreference",
      "backreferences are not supported: ripgrep's engine has none",
    );
  }
}

function expandPosixClasses(pattern: string): string {
  return pattern.replace(/\[:([a-z]+):\]/g, (_match, name: string) => {
    const expansion = POSIX_CLASSES.get(name);
    if (expansion === undefined) {
      throw new PatternError("character class", `unknown character class [:${name}:]`);
    }
    return expansion;
  });
}

/** The text of a `[...]` class, brackets included. POSIX has no escapes in one. */
function readClass(pattern: string, open: number): { text: string; end: number } {
  let index = open + 1;
  if (pattern.charAt(index) === "^") index++;
  if (pattern.charAt(index) === "]") index++;
  while (index < pattern.length) {
    if (pattern.startsWith("[:", index)) {
      const close = pattern.indexOf(":]", index);
      if (close !== -1) {
        index = close + 2;
        continue;
      }
    }
    if (pattern.charAt(index) === "]") {
      return { text: pattern.slice(open, index + 1), end: index + 1 };
    }
    index++;
  }
  // An unclosed `[` is a literal bracket, as in grep.
  return { text: "\\[", end: open + 1 };
}

/**
 * The pattern as a plain substring, or null when it is a real expression.
 *
 * A search whose pattern is literal can be answered by a SQL predicate over
 * the stored bytes instead of by reading every candidate file into the
 * isolate — which covers most of what agents search for (`grep -r TODO`,
 * `rg NEEDLE`). The check is deliberately conservative: a pattern that
 * *might* be an expression is reported as one, because the cost of being
 * wrong here is a wrong answer rather than a slow one.
 */
export function literalNeedle(pattern: string, dialect: Dialect): string | null {
  if (pattern === "") return null;
  if (dialect === "fixed") return pattern;
  // BRE leaves `+ ? ( ) { } |` literal until they are backslashed, and the
  // backslash is already in the set, so the two dialects differ only in how
  // much they reject.
  const metacharacters = dialect === "bre" ? /[\\.*[\]^$]/ : /[\\.*+?[\](){}|^$]/;
  return metacharacters.test(pattern) ? null : pattern;
}
