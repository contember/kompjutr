// ripgrep's pattern grammar (Rust's `regex`) to JS.
//
// The two look alike and differ where it is silent: JS reads `[]a]` as an empty
// class, `\A` as an `A`, and `\w` as ASCII. So a pattern is parsed and written
// anew, for the `v` flag, whose classes nest and subtract as Rust's do. What
// Rust refuses is refused here, except a `{` that starts no repetition: that is
// taken as itself.

import { PatternError } from "./pattern-kit.js";
import {
  classEscape,
  codePointAt,
  escaped,
  type Letters,
  parseClass,
  type RustScanner,
  readHex,
  readProperty,
  WORD,
} from "./rust-class.js";

export interface RustPattern {
  readonly source: string;
  /** What `-S` decides by: classes such as `\S` name no letter. */
  readonly letters: Readonly<Letters>;
}

export interface RustOptions {
  readonly ignoreCase: boolean;
  readonly multiline: boolean;
  /**
   * Every atom says whether it ignores case. Needed once any does: in V8 a class
   * without a word of its own takes that from a `(?i:…)` earlier in the pattern.
   */
  readonly spellsCase: boolean;
}

interface Flags {
  readonly ignoreCase: boolean;
  readonly dotMatchesNewline: boolean;
  readonly swapGreed: boolean;
  readonly verbose: boolean;
}

/** ripgrep's own limit, one level of which it takes for itself; the parser and V8 recurse as deep as a pattern nests. */
const NESTING_MAX = 250;
/** Rust counts repetitions in 32 bits. */
const REPETITION_MAX = 0xffff_ffff;

const WORD_START = `(?<!${WORD})(?=${WORD})`;
const WORD_END = `(?<=${WORD})(?!${WORD})`;
const ASSERTIONS: ReadonlyMap<string, string> = new Map([
  ["b", `(?:${WORD_START}|${WORD_END})`],
  ["B", `(?:(?<=${WORD})(?=${WORD})|(?<!${WORD})(?!${WORD}))`],
  ["<", WORD_START],
  [">", WORD_END],
  ["b{start}", WORD_START],
  ["b{end}", WORD_END],
  ["b{start-half}", `(?<!${WORD})`],
  ["b{end-half}", `(?!${WORD})`],
]);

/** Whether the pattern switches the case for a part of itself. */
export function setsCase(pattern: string): boolean {
  return /\(\?[A-Za-z-]*i/.test(pattern);
}

export function translateRust(pattern: string, options: RustOptions): RustPattern {
  const parser = new Parser(pattern, options);
  return { source: parser.parse(), letters: parser.letters };
}

class Parser implements RustScanner {
  at = 0;
  readonly letters: Letters = { any: false, uppercase: false };
  #flags: Flags;
  #depth = 0;

  constructor(
    readonly pattern: string,
    private readonly options: RustOptions,
  ) {
    const { ignoreCase } = options;
    this.#flags = { ignoreCase, dotMatchesNewline: false, swapGreed: false, verbose: false };
  }

  get verbose(): boolean {
    return this.#flags.verbose;
  }

  parse(): string {
    const source = this.#alternatives();
    if (this.at < this.pattern.length) throw invalid("unopened group");
    return source;
  }

  /** Up to the `)` that ends the group, or the end. */
  #alternatives(): string {
    let out = "";
    // The last atom stands apart, for the repetition that may follow it.
    let atom = "";
    let repetition: string | null = null;
    const flush = (): void => {
      out += repeated(atom, repetition);
      atom = "";
      repetition = null;
    };
    for (;;) {
      if (this.verbose) this.skipSpace();
      const char = this.pattern.charAt(this.at);
      if (char === "" || char === ")") {
        flush();
        return out;
      }
      if (char === "|") {
        flush();
        out += "|";
        this.at++;
        continue;
      }
      const next = this.#repetition();
      if (next === null) {
        flush();
        atom = this.#atom(char);
        continue;
      }
      if (atom === "") throw invalid("repetition operator missing expression");
      const merged: string | null = repetition === null ? next : mergedRepetition(repetition, next);
      if (merged === null) atom = `(?:${repeated(atom, repetition)})`;
      repetition = merged ?? next;
    }
  }

  nested(read: () => string): string {
    if (++this.#depth >= NESTING_MAX) {
      throw invalid(`exceeds the maximum number of nested parentheses/brackets (${NESTING_MAX})`);
    }
    const source = read();
    this.#depth--;
    return source;
  }

  #repetition(): string | null {
    const char = this.pattern.charAt(this.at);
    let operator: string;
    if (char === "*" || char === "+" || char === "?") {
      operator = char;
      this.at++;
    } else {
      const counted = /^\{\s*(\d*)\s*(?:(,)\s*(\d*)\s*)?\}/.exec(this.pattern.slice(this.at));
      const [text, low, comma, high] = counted ?? [];
      if (text === undefined || (low === "" && comma === undefined)) return null;
      if (low === "") throw invalid("repetition quantifier expects a valid decimal");
      if (high !== undefined && high !== "" && Number(low) > Number(high)) {
        throw invalid("invalid repetition count range");
      }
      if (Number(low) > REPETITION_MAX || Number(high ?? "") > REPETITION_MAX) {
        throw invalid("repetition quantifier expects a valid decimal");
      }
      operator = `{${low}${comma ?? ""}${high ?? ""}}`;
      this.at += text.length;
    }
    const lazy = this.pattern.charAt(this.at) === "?";
    if (lazy) this.at++;
    return lazy === this.#flags.swapGreed ? operator : `${operator}?`;
  }

  /** One atom's source; an assertion is grouped, because JS repeats none by itself. */
  #atom(char: string): string {
    if (char === "(") return this.#group();
    if (char === "[") return this.#cased(parseClass(this));
    if (char === "\\") return this.#escape();
    if (char === "^" || char === "$" || char === ".") {
      this.at++;
      if (char !== ".") return `(?:${char})`;
      return this.#flags.dotMatchesNewline ? "[\\s\\S]" : "[^\\n]";
    }
    const point = codePointAt(this.pattern, this.at);
    this.at += String.fromCodePoint(point).length;
    return this.#literal(point);
  }

  #group(): string {
    this.at++;
    const outer = this.#flags;
    const rest = this.pattern.slice(this.at);
    if (/^\?<?[=!]/.test(rest)) {
      throw new PatternError(
        "lookaround",
        "lookaround is not supported: neither POSIX grep nor ripgrep has it",
      );
    }
    const name = /^\?P?<[A-Za-z_][\w.[\]]*>/.exec(rest);
    const flags = /^\?([a-zA-Z-]*)([:)])/.exec(rest);
    if (name !== null) this.at += name[0].length;
    else if (flags !== null) {
      this.at += flags[0].length;
      this.#flags = changedFlags(outer, flags[1] ?? "");
      // `(?i)` holds up to the end of the group it stands in, and matches nothing itself.
      if (flags[2] === ")") return "";
    } else if (rest.startsWith("?")) throw invalid("unrecognized group");
    const inner = this.nested(() => this.#alternatives());
    if (this.pattern.charAt(this.at) !== ")") throw invalid("unclosed group");
    this.at++;
    this.#flags = outer;
    return `(?:${inner})`;
  }

  #escape(): string {
    const kind = this.pattern.charAt(this.at + 1);
    if (kind === "") throw invalid("incomplete escape sequence, reached end of pattern");
    if (/[0-9]/.test(kind)) {
      throw new PatternError(
        "backreference",
        "backreferences are not supported: ripgrep's engine has none",
      );
    }
    if (kind === "x" || kind === "u" || kind === "U") return this.#literal(readHex(this));
    if (kind === "p" || kind === "P") return this.#cased(readProperty(this));
    this.at += 2;
    if (kind === "A") return this.options.multiline ? "(?:(?<![\\s\\S]))" : "(?:^)";
    if (kind === "z") return this.options.multiline ? "(?:(?![\\s\\S]))" : "(?:$)";
    let assertion = kind;
    if (kind === "b") {
      const special = /^\{(?:start|end)(?:-half)?\}/.exec(this.pattern.slice(this.at))?.[0] ?? "";
      assertion += special;
      this.at += special.length;
    }
    const asserted = ASSERTIONS.get(assertion);
    if (asserted !== undefined) return `(?:${asserted})`;
    const meaning = classEscape(kind);
    return typeof meaning === "string" ? meaning : this.#literal(meaning);
  }

  #literal(point: number): string {
    this.saw(point);
    this.require(point);
    return this.#cased(escaped(point));
  }

  #cased(atom: string): string {
    return this.options.spellsCase ? `(?${this.#flags.ignoreCase ? "" : "-"}i:${atom})` : atom;
  }

  saw(point: number): void {
    this.letters.any = true;
    if (hasUppercase(String.fromCodePoint(point))) this.letters.uppercase = true;
  }

  require(point: number): void {
    if (point === 0) throw new PatternError("escape", "a NUL is impossible to match");
    if (point === 0x0a && !this.options.multiline) {
      throw new PatternError("escape", "a newline is impossible to match without --multiline");
    }
  }

  /** In verbose mode, white space and comments. */
  skipSpace(): void {
    const space = /^(?:\p{White_Space}|#[^\n]*)+/u.exec(this.pattern.slice(this.at));
    if (space !== null) this.at += space[0].length;
  }
}

function repeated(atom: string, repetition: string | null): string {
  return atom + (repetition ?? "");
}

/** `x**` as `x*`: JS would try every way to split a text between nested repetitions. */
function mergedRepetition(inner: string, outer: string): string | null {
  if (!/^[*+?]$/.test(inner) || !/^[*+]$/.test(outer)) return null;
  return inner === "+" && outer === "+" ? "+" : "*";
}

export function hasUppercase(text: string): boolean {
  return /\p{Uppercase}/u.test(text);
}

function changedFlags(from: Flags, letters: string): Flags {
  if (letters.endsWith("-")) throw invalid("dangling flag negation operator");
  let next = from;
  let on = true;
  for (const letter of letters) {
    if (letter === "-") on = false;
    else if (letter === "i") next = { ...next, ignoreCase: on };
    else if (letter === "s") next = { ...next, dotMatchesNewline: on };
    else if (letter === "U") next = { ...next, swapGreed: on };
    else if (letter === "x") next = { ...next, verbose: on };
    // Lines are searched one by one, and Unicode is on: both hold already.
    else if (!on || (letter !== "m" && letter !== "u")) {
      throw invalid(`the flag \`${on ? "" : "-"}${letter}\` is not supported`);
    }
  }
  return next;
}

function invalid(reason: string): PatternError {
  return new PatternError("pattern", `regex parse error: ${reason}`);
}
