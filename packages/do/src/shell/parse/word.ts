// Word scanning: quotes, escapes, globs, parameters, and command
// substitutions. Every scanner returns ordered parts, because only some parts
// of a word may split, match paths, or expand a tilde.
//
// `$( … )`, backquotes, `$(( … ))`, and `${…}` words recurse through `Nest`,
// which bounds the depth and reaches the parser without an import cycle. Every
// `$` form this shell does not implement is rejected by name rather than read
// as literal text.
//
// Indexing goes through `charAt`, which returns "" past the end, so the
// scanners need no bounds cast and no non-null assertion.

import { readAnsiC } from "./ansi-c.js";
import { ShellSyntaxError, type WordPart } from "./ast.js";
import {
  identifierAt,
  readBraced,
  refuseComputed,
  type Scanners,
  type WordScan,
} from "./braced.js";
import type { Nest } from "./nesting.js";
import { readOperator } from "./operators.js";

export type { WordScan } from "./braced.js";

/**
 * Where quoted text is read, which decides what ends it and which escapes
 * lose their backslash: a double-quoted string, the word of a double-quoted
 * `${NAME:-word}`, or an unquoted here-document body.
 */
type QuotedDialect = "double" | "operand" | "heredoc";

const ESCAPES: Readonly<Record<QuotedDialect, string>> = {
  double: '"\\$`',
  operand: '"\\$`}',
  heredoc: "\\$`",
};

const WORD_END = new Set([" ", "\t", "\r", "\n"]);
const DIGIT = /[0-9]/;

function reject(construct: string, at: number): never {
  throw new ShellSyntaxError(construct, `${construct} is not supported`, at);
}

/**
 * An unquoted word up to a blank or an operator, or with `stops` a word inside
 * `${…}` up to an unquoted character of `stops`, where blanks and operators
 * are ordinary characters.
 */
export function readWord(source: string, start: number, nest: Nest, stops = ""): WordScan {
  const operand = stops !== "";
  const parts: WordPart[] = [];
  let literal = "";
  let index = start;

  const flushLiteral = (): void => {
    if (literal !== "") {
      parts.push({ kind: "Literal", value: literal });
      literal = "";
    }
  };
  const push = (part: WordPart, end: number): void => {
    flushLiteral();
    parts.push(part);
    index = end;
  };

  while (index < source.length) {
    const char = source.charAt(index);

    if (operand) {
      if (stops.includes(char)) break;
    } else if (WORD_END.has(char) || readOperator(source, index) !== null) {
      break;
    }

    if (char === "\\" && source.charAt(index + 1) === "\n") {
      index += 2;
      continue;
    }
    if (char === "\\") {
      if (index + 1 >= source.length) {
        throw new ShellSyntaxError("escape", "trailing backslash", index);
      }
      push({ kind: "Escaped", value: source.charAt(index + 1) }, index + 2);
      continue;
    }

    if (char === "'") {
      const close = source.indexOf("'", index + 1);
      if (close === -1) throw new ShellSyntaxError("quote", "unterminated single quote", index);
      push({ kind: "SingleQuoted", value: source.slice(index + 1, close) }, close + 1);
      continue;
    }

    if (char === '"') {
      const scan = readQuoted(source, index + 1, nest, "double");
      flushLiteral();
      parts.push(...scan.parts);
      index = scan.end;
      continue;
    }

    if (char === "`") {
      const scan = readBackquote(source, index, nest, "unquoted");
      push(scan.part, scan.end);
      continue;
    }

    if (char === "$") {
      const expansion = readDollar(source, index, false, nest);
      if (expansion !== null) {
        if (
          !operand &&
          expansion.part.kind === "Parameter" &&
          source.charAt(index + 1) !== "{" &&
          source.charAt(expansion.end) === "{"
        ) {
          // Bash expands braces first, so `$X{a,b}` names `$Xa` and `$Xb`.
          reject("brace expansion after an unbraced parameter", expansion.end);
        }
        push(expansion.part, expansion.end);
        continue;
      }
    }

    // Unquoted glob metacharacters. A `[` only opens a class if it closes.
    if (char === "*" || char === "?") {
      push({ kind: "Glob", value: char }, index + 1);
      continue;
    }
    if (char === "[") {
      const found = classAt(source, index, stops);
      if (found !== null) {
        // Bash forms a class after expansion: with one inside, only `[` is marked.
        const end = found.whole ? found.close + 1 : index + 1;
        push({ kind: "Glob", value: source.slice(index, end) }, end);
        continue;
      }
    }

    literal += char;
    index++;
  }

  flushLiteral();
  return { parts, end: index };
}

/**
 * Quoted text from `start`, just past its opening character. A `double`
 * string ends past its `"`, an `operand` at its `}` (not consumed), and a
 * `heredoc` body at the end of the source. Every part is quoted.
 */
export function readQuoted(
  source: string,
  start: number,
  nest: Nest,
  dialect: QuotedDialect,
): WordScan {
  const parts: WordPart[] = [];
  let value = "";
  let index = start;
  // Inside an operand, a nested `"…"` only protects a `}`; its text stays quoted.
  let nested = false;
  const flushValue = (keepEmpty = false): void => {
    if (value !== "" || keepEmpty) {
      parts.push({ kind: "DoubleQuoted", value });
      value = "";
    }
  };

  while (index < source.length) {
    const char = source.charAt(index);
    if (dialect === "double" && char === '"') {
      flushValue(parts.length === 0);
      return { parts, end: index + 1 };
    }
    if (dialect === "operand") {
      if (char === "$" && source.charAt(index + 1) === "'" && !nested) {
        // Bash decodes `$'…'` even in the word of a double-quoted `${NAME:-word}`.
        const decoded = readAnsiC(source, index + 2);
        flushValue();
        parts.push({ kind: "SingleQuoted", value: decoded.value });
        index = decoded.end;
        continue;
      }
      if (char === '"') {
        nested = !nested;
        index++;
        continue;
      }
      if (char === "}" && !nested) {
        flushValue();
        return { parts, end: index };
      }
      if (char === "'" && !nested) {
        // Bash pairs the quote to find the `}` but then keeps it as text.
        throw new ShellSyntaxError(
          "parameter expansion",
          "a single quote in the word of a double-quoted parameter expansion is not supported",
          index,
        );
      }
    }
    if (char === "\\") {
      const escaped = source.charAt(index + 1);
      if (escaped === "\n") {
        index += 2;
        continue;
      }
      if (escaped !== "" && ESCAPES[dialect].includes(escaped)) {
        value += escaped;
        index += 2;
        continue;
      }
      // Any other backslash is text, which is what `grep "a\.b"` depends on.
      value += char;
      index++;
      continue;
    }
    if (char === "`") {
      const scan = readBackquote(source, index, nest, dialect === "heredoc" ? "heredoc" : "double");
      flushValue();
      parts.push(scan.part);
      index = scan.end;
      continue;
    }
    if (char === "$") {
      const expansion = readDollar(source, index, true, nest);
      if (expansion !== null) {
        flushValue();
        parts.push(expansion.part);
        index = expansion.end;
        continue;
      }
    }
    value += char;
    index++;
  }

  if (dialect === "heredoc") {
    flushValue();
    return { parts, end: index };
  }
  if (dialect === "double") {
    throw new ShellSyntaxError("quote", "unterminated double quote", start - 1);
  }
  throw new ShellSyntaxError("parameter expansion", "unterminated parameter expansion", start);
}

/**
 * A backquoted command. Inside it a backslash keeps its meaning except before
 * `$`, `` ` ``, `\`, and, within double quotes, `"`; the text left is parsed
 * as a list.
 */
function readBackquote(
  source: string,
  start: number,
  nest: Nest,
  context: "unquoted" | "double" | "heredoc",
): { readonly part: WordPart; readonly end: number } {
  let text = "";
  let index = start + 1;
  while (index < source.length) {
    const char = source.charAt(index);
    if (char === "`") {
      const body = nest.enter(start).backquoted(text);
      return {
        part: { kind: "CommandSubstitution", body, quoted: context !== "unquoted", offset: start },
        end: index + 1,
      };
    }
    const next = source.charAt(index + 1);
    if (char === "\\" && ("$`\\".includes(next) || (context === "double" && next === '"'))) {
      text += next;
      index += 2;
      continue;
    }
    text += char;
    index++;
  }
  throw new ShellSyntaxError(
    "command substitution",
    "unterminated command substitution: no closing backquote",
    start,
  );
}

/** The expansion starting at `$`, or null when the `$` is literal text. */
export function readDollar(
  source: string,
  start: number,
  quoted: boolean,
  nest: Nest,
): { readonly part: WordPart; readonly end: number } | null {
  const next = source.charAt(start + 1);
  if (next === "(") {
    if (source.charAt(start + 2) === "(")
      return readArithmeticOrSubstitution(source, start, quoted, nest);
    const { body, end } = nest.enter(start).substitution(source, start + 2);
    return { part: { kind: "CommandSubstitution", body, quoted, offset: start }, end };
  }
  if (!quoted && next === "'") {
    const decoded = readAnsiC(source, start + 2);
    return { part: { kind: "SingleQuoted", value: decoded.value }, end: decoded.end };
  }
  if (!quoted && next === '"') reject('locale translation ($"…")', start);
  if (DIGIT.test(next)) {
    throw new ShellSyntaxError(
      "parameter expansion",
      `parameter expansion for positional parameter $${next} is not supported`,
      start,
    );
  }
  if (next === "?") {
    return { part: { kind: "Parameter", name: "?", quoted }, end: start + 2 };
  }
  if (next !== "" && "*@#-$!".includes(next)) {
    throw new ShellSyntaxError(
      "parameter expansion",
      `parameter expansion for special parameter $${next} is not supported`,
      start,
    );
  }
  if (next === "{") return readBraced(source, start, quoted, nest, SCANNERS);
  const name = identifierAt(source, start + 1);
  if (name === null) return null;
  refuseComputed(name, start);
  return { part: { kind: "Parameter", name, quoted }, end: start + 1 + name.length };
}

const SCANNERS: Scanners = {
  word: readWord,
  operand: (source, start, nest) => readQuoted(source, start, nest, "operand"),
  arithmetic: (source, start, nest, colon) => {
    const scan = readArithmetic(source, start, nest, colon ? ":}" : "}");
    if (scan !== null) return scan;
    throw new ShellSyntaxError("parameter expansion", "unterminated parameter expansion", start);
  },
};

/**
 * `$((` at `start`. Bash reads it as a command substitution of a subshell
 * when its parentheses do not close as `))`, as in `$((cd a; ls) | wc -l)`.
 */
function readArithmeticOrSubstitution(
  source: string,
  start: number,
  quoted: boolean,
  nest: Nest,
): { readonly part: WordPart; readonly end: number } {
  return nest.once(source, start, quoted, () => {
    const inner = nest.enter(start);
    const scan = readArithmetic(source, start + 3, inner, "))");
    if (scan !== null && source.startsWith("))", scan.end)) {
      return {
        part: { kind: "Arithmetic", parts: scan.parts, quoted, offset: start },
        end: scan.end + 2,
      };
    }
    try {
      const { body, end } = inner.substitution(source, start + 2);
      return { part: { kind: "CommandSubstitution", body, quoted, offset: start }, end };
    } catch (error) {
      if (scan !== null || !(error instanceof ShellSyntaxError)) throw error;
      throw new ShellSyntaxError(
        "arithmetic expansion",
        "unterminated arithmetic expansion",
        start,
      );
    }
  });
}

/**
 * Arithmetic text from `start`, read as Bash reads `$(( … ))`: as if double
 * quoted, with `"` removed and `'` kept as text. It ends, not consumed, at a
 * `)` that no `(` opened (`))` ends `$(( … ))`), or at a character of `ends`
 * outside parentheses and quotes; a `:` there closes a `?` before it ends the
 * text. Null when nothing ends it.
 */
function readArithmetic(source: string, start: number, nest: Nest, ends: string): WordScan | null {
  const parts: WordPart[] = [];
  let value = "";
  let depth = 0;
  let ternaries = 0;
  let quote: "'" | '"' | null = null;
  const flush = (): void => {
    if (value !== "") parts.push({ kind: "DoubleQuoted", value });
    value = "";
  };
  for (let index = start; index < source.length; ) {
    const char = source.charAt(index);
    if (quote === "'") {
      // Bash keeps a single-quoted span as text, which the evaluator then rejects.
      if (char === "'") quote = null;
      value += char;
      index++;
      continue;
    }
    if (quote === null) {
      if (depth === 0 && (char === ")" ? ends === "))" : ends.includes(char))) {
        if (char !== ":" || ternaries === 0) {
          flush();
          return { parts, end: index };
        }
        ternaries--;
      } else if (depth === 0 && char === "?") {
        ternaries++;
      }
      if (char === "(") depth++;
      if (char === ")" && depth > 0) depth--;
      if (char === "'") {
        quote = "'";
        value += char;
        index++;
        continue;
      }
    }
    if (char === "\\") {
      const escaped = source.charAt(index + 1);
      if (escaped === "\n") {
        index += 2;
        continue;
      }
      if (escaped !== "" && ESCAPES.double.includes(escaped)) {
        value += escaped;
        index += 2;
        continue;
      }
    }
    if (char === '"') {
      quote = quote === null ? '"' : null;
      index++;
      continue;
    }
    if (char === "`" || char === "$") {
      const expansion =
        char === "`"
          ? readBackquote(source, index, nest, "double")
          : readDollar(source, index, true, nest);
      if (expansion !== null) {
        flush();
        parts.push(expansion.part);
        index = expansion.end;
        continue;
      }
    }
    value += char;
    index++;
  }
  return null;
}

/**
 * Where the `[...]` class opened at `open` closes, or null when it does not
 * close within the word. `whole` is false when the class holds an expansion,
 * a quote, or an escape. A class skips `[:name:]`, `[=c=]`, and `[.c.]`, and
 * never spans a path separator, nor in a plain word a blank or an operator;
 * inside `${…}` it stops only at a character of `stops`.
 */
function classAt(
  source: string,
  open: number,
  stops: string,
): { readonly close: number; readonly whole: boolean } | null {
  let index = open + 1;
  if (source.charAt(index) === "!" || source.charAt(index) === "^") index++;
  if (source.charAt(index) === "]") index++; // A leading `]` is a literal member.
  let whole = true;
  const ends = (at: number): boolean => {
    const char = source.charAt(at);
    if (stops !== "") return stops.includes(char);
    return char === "/" || WORD_END.has(char) || readOperator(source, at) !== null;
  };
  while (index < source.length) {
    const char = source.charAt(index);
    if (char === "]") return { close: index, whole };
    if (ends(index)) return null;
    const kind = source.charAt(index + 1);
    if (char === "[" && kind !== "" && ":=.".includes(kind)) {
      const close = source.indexOf(`${kind}]`, index + 2);
      let at = index + 2;
      while (at < close && !ends(at)) at++;
      if (close !== -1 && at === close) {
        index = close + 2;
        continue;
      }
    }
    if ("$`'\"\\".includes(char)) whole = false;
    index++;
  }
  return null;
}
