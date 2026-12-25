// Pattern dialects.
//
// The engine is JS `RegExp`, which is neither POSIX BRE/ERE nor Rust's
// `regex`. Anything that maps mechanically is translated; anything that does
// not is rejected by name. Silently running a pattern that means something
// else is the failure mode this exists to prevent — a `grep '\(a\)'` that
// matched a literal paren would return plausible, wrong output.

export class PatternError extends Error {
  readonly construct: string;

  constructor(construct: string, message: string) {
    super(message);
    this.name = "PatternError";
    this.construct = construct;
  }
}

/** `rust` is ripgrep's: ERE plus the hexadecimal escapes of Rust's `regex`. */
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
}

/** POSIX classes JS has no syntax for. */
const POSIX_CLASSES: ReadonlyMap<string, string> = new Map([
  ["alpha", "A-Za-z"],
  ["digit", "0-9"],
  ["alnum", "A-Za-z0-9"],
  ["upper", "A-Z"],
  ["lower", "a-z"],
  ["space", " \\t\\n\\r\\f\\v"],
  ["blank", " \\t"],
  ["punct", "!-/:-@\\[-`{-~"],
  ["xdigit", "0-9A-Fa-f"],
  ["word", "A-Za-z0-9_"],
  ["cntrl", "\\x00-\\x1f\\x7f"],
  ["print", "\\x20-\\x7e"],
  ["graph", "\\x21-\\x7e"],
]);

export function compilePattern(pattern: string, options: PatternOptions): RegExp {
  let source =
    options.dialect === "fixed"
      ? escapeLiteral(pattern)
      : options.dialect === "bre"
        ? translateBre(pattern)
        : options.dialect === "rust"
          ? translateRust(pattern, options.multiline ?? false)
          : translateEre(pattern);

  if (options.wholeLine) source = `^(?:${source})$`;
  else if (options.wholeWord) source = `(?<![A-Za-z0-9_])(?:${source})(?![A-Za-z0-9_])`;

  try {
    return new RegExp(source, options.ignoreCase ? "giu" : "gu");
  } catch {
    // The `u` flag rejects some escapes GNU accepts; retry without it before
    // giving up, so a pattern like `\d` in a byte-oriented search still runs.
    if (options.dialect === "rust") rejectAstralEscape(source);
    try {
      return new RegExp(source, options.ignoreCase ? "gi" : "g");
    } catch (error) {
      throw new PatternError("pattern", `invalid pattern: ${String(error)}`);
    }
  }
}

/** Compile repeated `-e` occurrences as one OR expression. */
export function compilePatternSet(patterns: readonly string[], options: PatternOptions): RegExp {
  const compiled = patterns.map((pattern) => compilePattern(pattern, options));
  const first = compiled[0];
  if (first === undefined) throw new PatternError("pattern", "at least one pattern is required");
  if (compiled.length === 1) return first;
  if (options.dialect === "rust" && !first.unicode) {
    for (const { source } of compiled) rejectAstralEscape(source);
  }
  return new RegExp(compiled.map((pattern) => `(?:${pattern.source})`).join("|"), first.flags);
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
      const end =
        char === "["
          ? readClass(pattern.source, index, true).end
          : escapeEnd(pattern.source, index);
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
 * forms Rust's `regex` does not have and rg users therefore cannot mean.
 */
function translateEre(pattern: string): string {
  reject(pattern);
  return expandPosixClasses(pattern);
}

/** ripgrep's grammar to JS: ERE, with its hexadecimal escapes spelled as JS spells them. */
function translateRust(pattern: string, multiline: boolean): string {
  reject(pattern);
  const source = replaceHexEscapes(
    pattern,
    (point) => {
      const hex = point.toString(16);
      return point > 0xffff ? `\\u{${hex}}` : `\\u${hex.padStart(4, "0")}`;
    },
    (point) => {
      if (point === 0) throw new PatternError("escape", "a NUL is impossible to match");
      if (point === 0x0a && !multiline) {
        throw new PatternError("escape", "a newline is impossible to match without --multiline");
      }
    },
  );
  return expandPosixClasses(source);
}

const HEX_WIDTH: ReadonlyMap<string, number> = new Map([
  ["x", 2],
  ["u", 4],
  ["U", 8],
]);

const CLASS_ESCAPE = String.raw`\\(?:n|[xuU]\{[^}]*\}|x[^{].|u[^{].{3}|U[^{].{7})`;
/** What a class holds when that is only hexadecimal escapes, `\n` and ranges of them. */
const HEX_CLASS = new RegExp(String.raw`^(?=.*\\[xuU])(?:${CLASS_ESCAPE}(?:-${CLASS_ESCAPE})?)+$`);

/**
 * Replace `\xHH`, `\uHHHH`, `\UHHHHHHHH` and their `{H…}` forms, refusing what
 * Rust's `regex` refuses. `required` hears of each character the pattern asks
 * for by itself: outside a class, or as all that a class holds.
 */
function replaceHexEscapes(
  pattern: string,
  replace: (point: number) => string,
  required: (point: number) => void = () => {},
): string {
  const token = /\[:\^?\w+:\]|\\(?:([xuU])(?:\{([^}]*)\}|([0-9A-Fa-f]{0,8}))|[\s\S])|\[\^?\]?|\]/g;
  let classStart = -1;
  let members = new Set<number>();
  // A `]` that opens a class is literal in Rust, and so is a `-` after it; JS closes the class.
  let leadingBracket = -1;
  let out = "";
  let copied = 0;
  for (const match of pattern.matchAll(token)) {
    const [text, kind, braced, bare = ""] = match;
    if (kind === undefined) {
      if (text === "]") {
        const [only] = members;
        if (
          only !== undefined &&
          members.size === 1 &&
          HEX_CLASS.test(pattern.slice(classStart, match.index))
        ) {
          required(only);
        }
        classStart = -1;
        members = new Set();
      } else if (text.startsWith("[") && !text.startsWith("[:") && classStart < 0) {
        classStart = match.index + 1;
        leadingBracket = text.endsWith("]") ? match.index + text.length - 1 : -1;
      } else if (text === "\\n" && classStart >= 0) {
        members.add(0x0a);
      }
      continue;
    }
    const width = HEX_WIDTH.get(kind) ?? 0;
    const digits = braced ?? bare.slice(0, width);
    const point = Number.parseInt(digits, 16);
    const written = braced === undefined ? digits.length === width : /^[0-9A-Fa-f]+$/.test(digits);
    if (!written || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) {
      throw new PatternError("escape", `invalid hexadecimal escape in pattern: ${text}`);
    }
    const end = match.index + 2 + (braced === undefined ? width : braced.length + 2);
    if (classStart < 0) required(point);
    else members.add(point);
    if (classStart >= 0 && leadingBracket >= copied) {
      if (pattern.startsWith("--", leadingBracket + 1)) {
        throw new PatternError("character class", "a set difference in a class is not supported");
      }
      const dash = pattern[leadingBracket + 1] === "-";
      out += `${pattern.slice(copied, leadingBracket)}\\u005d${dash ? "\\u002d" : ""}`;
      copied = leadingBracket + (dash ? 2 : 1);
    }
    out += pattern.slice(copied, match.index) + replace(point);
    copied = end;
  }
  return out + pattern.slice(copied);
}

/** Without the `u` flag JS reads `\u{1f600}` as a repeated `u`: refuse, never match nothing. */
function rejectAstralEscape(source: string): void {
  if (/(?<!\\)(?:\\\\)*\\u\{/.test(source)) {
    throw new PatternError(
      "escape",
      "an escape above FFFF cannot be combined with the other escapes of this pattern",
    );
  }
}

/** Whether `-S` makes the pattern case-sensitive; an escape counts as the character it names. */
export function hasUppercase(pattern: string, dialect: Dialect): boolean {
  if (dialect !== "rust") return /[A-Z]/.test(pattern);
  let named = false;
  const rest = replaceHexEscapes(pattern, (point) => {
    if (/\p{Uppercase}/u.test(String.fromCodePoint(point))) named = true;
    return "";
  });
  return named || /[A-Z]/.test(rest);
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
      emit(expandPosixClasses(scan.text));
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

/** The text of a `[...]` class, brackets included. POSIX has no escapes in one; JS has. */
function readClass(pattern: string, open: number, escapes = false): { text: string; end: number } {
  let index = open + 1;
  if (pattern.charAt(index) === "^") index++;
  if (pattern.charAt(index) === "]") index++;
  while (index < pattern.length) {
    if (escapes && pattern.charAt(index) === "\\") {
      index += 2;
      continue;
    }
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
