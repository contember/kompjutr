// sed scripts: commands separated by `;` or newlines, each with an optional
// address or `a,b` range and `!`. Commands are `s`, `p`, `d`, `q`, `=`, the
// one-line `a`, `i`, `c`, and `{ }` blocks. The hold space, labels, branches,
// and file commands are refused by name. Diagnostics follow GNU's `-e expression #N, char M:`.

import { compilePatternSet, PatternError } from "../search/regex.js";
import { patternBytes, replacementBytes } from "./byte-text.js";

/** The escapes GNU sed converts in `a`, `i`, and `c` text. */
const TEXT_ESCAPES = new Map([
  ["a", "\x07"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
  ["v", "\v"],
]);

/** `\d`, `\o`, `\x` in `a`, `i`, `c` text: the digits each takes. */
const NUMERIC_ESCAPES = new Map([
  ["d", { pattern: /^[0-9]{1,3}/, radix: 10 }],
  ["o", { pattern: /^[0-7]{1,3}/, radix: 8 }],
  ["x", { pattern: /^[0-9a-fA-F]{1,2}/, radix: 16 }],
]);

/** What a script gives for a line of text, and for one that is not valid UTF-8. */
export interface SedPattern {
  readonly text: RegExp;
  /** Compiled when a line first needs it; throws `SedScriptError`. */
  readonly bytes: () => RegExp;
}

export interface Replacement {
  readonly text: readonly ReplacementPart[];
  readonly bytes: readonly ReplacementPart[];
}

export type Address =
  | { readonly kind: "line"; readonly line: number }
  /** `+N` as a range end: the N lines after the start. */
  | { readonly kind: "relative"; readonly count: number }
  | { readonly kind: "last" }
  | { readonly kind: "regex"; readonly pattern: SedPattern };

export type Action =
  | {
      readonly kind: "s";
      readonly pattern: SedPattern;
      readonly replacement: Replacement;
      /** `g` replaces this occurrence and every later one. */
      readonly global: boolean;
      /** The first occurrence to replace, from a numeric flag; 1 by default. */
      readonly occurrence: number;
      readonly print: boolean;
    }
  | { readonly kind: "p" }
  | { readonly kind: "d" }
  | { readonly kind: "=" }
  | { readonly kind: "q"; readonly status: number }
  /** `text` is null for `a\` at the end of the script, which writes nothing. */
  | { readonly kind: "a" | "i" | "c"; readonly text: string | null }
  | { readonly kind: "block"; readonly commands: readonly SedCommand[] };

export type ReplacementPart =
  | { readonly kind: "text"; readonly value: string }
  | { readonly kind: "group"; readonly index: number };

export interface SedCommand {
  readonly from: Address | null;
  readonly to: Address | null;
  readonly negated: boolean;
  readonly action: Action;
}

export class SedScriptError extends Error {}

const HOLD = "the hold space is not supported";
const BRANCHES = "branches and labels are not supported";
const FILES = "file commands are not supported";

const REFUSED: ReadonlyMap<string, string> = new Map([
  ["h", HOLD],
  ["H", HOLD],
  ["g", HOLD],
  ["G", HOLD],
  ["x", HOLD],
  ["b", BRANCHES],
  ["t", BRANCHES],
  ["T", BRANCHES],
  [":", BRANCHES],
  ["r", FILES],
  ["R", FILES],
  ["w", FILES],
  ["W", FILES],
  ...["n", "N", "D", "P", "y", "l", "e", "F", "z"].map((letter): [string, string] => [
    letter,
    `\`${letter}' is not supported`,
  ]),
]);

export function parseScripts(scripts: readonly string[], extended: boolean): SedCommand[] {
  const commands: SedCommand[] = [];
  for (const [index, script] of scripts.entries()) {
    commands.push(...new ScriptParser(script, index + 1, extended).parse());
  }
  return commands;
}

class ScriptParser {
  #at = 0;

  constructor(
    private readonly source: string,
    private readonly expression: number,
    private readonly extended: boolean,
  ) {}

  parse(): SedCommand[] {
    const commands = this.#sequence(false);
    if (this.#at < this.source.length) this.#fail("unexpected `}'", this.#at + 1);
    return commands;
  }

  /** Commands up to the end of the script, or through the `}` closing a block. */
  #sequence(inBlock: boolean): SedCommand[] {
    const commands: SedCommand[] = [];
    for (;;) {
      this.#skip(" \t\n;");
      if (this.#peek() === "}") {
        if (!inBlock) return commands;
        this.#at++;
        return commands;
      }
      if (this.#at >= this.source.length) {
        if (inBlock) this.#fail("unmatched `{'", 0);
        return commands;
      }
      commands.push(this.#command());
      this.#skip(" \t");
      const next = this.#peek();
      if (next !== "" && next !== ";" && next !== "\n" && next !== "}") {
        this.#fail(`extra characters after command`);
      }
    }
  }

  #command(): SedCommand {
    const from = this.#address();
    let to: Address | null = null;
    if (from !== null && this.#peek() === ",") {
      this.#at++;
      this.#skip(" \t");
      to = this.#rangeEnd();
    }
    this.#skip(" \t");
    let negated = false;
    while (this.#peek() === "!") {
      negated = true;
      this.#at++;
      this.#skip(" \t");
    }
    const letter = this.#take();
    if (letter === "") this.#fail("missing command");
    // Line 0 only starts a range whose end is a regex, which may match line 1.
    if (from?.kind === "line" && from.line === 0 && to?.kind !== "regex") {
      this.#fail("invalid usage of line address 0");
    }
    return { from, to, negated, action: this.#action(letter) };
  }

  #rangeEnd(): Address {
    if (this.#peek() === "+") {
      this.#at++;
      const digits = /^[0-9]+/.exec(this.source.slice(this.#at))?.[0] ?? "";
      if (digits === "") this.#fail("unexpected `,'");
      this.#at += digits.length;
      return { kind: "relative", count: Number(digits) };
    }
    const to = this.#address();
    if (to === null) this.#fail("unexpected `,'");
    return to;
  }

  #address(): Address | null {
    const char = this.#peek();
    if (/[0-9]/.test(char)) {
      const digits = /^[0-9]+/.exec(this.source.slice(this.#at))?.[0] ?? "";
      this.#at += digits.length;
      return { kind: "line", line: Number(digits) };
    }
    if (char === "$") {
      this.#at++;
      return { kind: "last" };
    }
    if (char === "/" || char === "\\") {
      if (char === "\\") this.#at++;
      const delimiter = this.#take();
      const body = this.#delimited(delimiter, "unterminated address regex");
      const ignoreCase = this.#peek() === "I";
      if (ignoreCase) this.#at++;
      return { kind: "regex", pattern: this.#regex(body, ignoreCase) };
    }
    return null;
  }

  #action(letter: string): Action {
    switch (letter) {
      case "s":
        return this.#substitute();
      case "p":
        return { kind: "p" };
      case "d":
        return { kind: "d" };
      case "=":
        return { kind: "=" };
      case "q": {
        this.#skip(" \t");
        const digits = /^[0-9]*/.exec(this.source.slice(this.#at))?.[0] ?? "";
        this.#at += digits.length;
        return { kind: "q", status: digits === "" ? 0 : Number(digits) };
      }
      case "a":
      case "i":
      case "c":
        return { kind: letter, text: this.#text() };
      case "{":
        return { kind: "block", commands: this.#sequence(true) };
      default: {
        const refused = REFUSED.get(letter);
        if (refused !== undefined) this.#fail(refused);
        this.#fail(`unknown command: \`${letter}'`, this.#at);
      }
    }
  }

  #substitute(): Action {
    const delimiter = this.#take();
    if (delimiter === "" || delimiter === "\n" || delimiter === "\\") {
      this.#fail("unterminated `s' command");
    }
    const pattern = this.#delimited(delimiter, "unterminated `s' command");
    const replacement = this.#delimited(delimiter, "unterminated `s' command", true);
    let global = false;
    let print = false;
    let ignoreCase = false;
    let occurrence = 1;
    for (;;) {
      const flag = this.#peek();
      const digits = /^[0-9]+/.exec(this.source.slice(this.#at))?.[0];
      if (digits !== undefined) {
        occurrence = Number(digits);
        if (occurrence === 0)
          this.#fail("number option to `s' command may not be zero", this.#at + 1);
        this.#at += digits.length;
        continue;
      }
      if (flag === "g") global = true;
      else if (flag === "p") print = true;
      else if (flag === "i" || flag === "I") ignoreCase = true;
      else if (flag === "" || " \t;\n}".includes(flag)) break;
      else this.#fail("unknown option to `s'", this.#at + 1);
      this.#at++;
    }
    return {
      kind: "s",
      pattern: this.#regex(pattern, ignoreCase),
      replacement: {
        text: replacementParts(replacement),
        bytes: replacementParts(replacementBytes(replacement)),
      },
      global,
      occurrence,
      print,
    };
  }

  /**
   * `a`, `i`, `c` text, GNU's way: leading blanks and one `\` (with a newline
   * after it) are skipped; then up to an unescaped newline, where `\` before a
   * newline continues the text, `\t`-style and numeric escapes are converted,
   * and any other `\x` is `x`.
   */
  #text(): string | null {
    this.#skip(" \t");
    if (this.#peek() === "\\") {
      this.#at++;
      if (this.#peek() === "\n") this.#at++;
      else if (this.#at === this.source.length) return null;
    }
    let text = "";
    while (this.#at < this.source.length) {
      const char = this.source.charAt(this.#at);
      if (char === "\n") break;
      this.#at++;
      if (char !== "\\") {
        text += char;
        continue;
      }
      const next = this.source.charAt(this.#at);
      this.#at++;
      text += TEXT_ESCAPES.get(next) ?? this.#numericEscape(next) ?? next;
    }
    return text;
  }

  /**
   * GNU's `\dNNN`, `\oNNN`, `\xHH` (up to that many digits, modulo 256) and
   * `\cX`, after `\` and `letter` were read; null when `letter` starts none.
   * Text is UTF-8 here, so a byte above 0x7f cannot stand alone and is refused.
   */
  #numericEscape(letter: string): string | null {
    let code: number;
    if (letter === "c") {
      const target = this.source.charAt(this.#at);
      if (target === "" || target === "\n") this.#fail("`\\c' at the end of text is not supported");
      if (target === "\\") {
        const after = this.source.charAt(this.#at + 1);
        if (after === "") this.#fail("`\\c\\' at the end of the script is not supported");
        if (after !== "\\") this.#fail("recursive escaping after \\c not allowed", this.#at + 2);
      }
      this.#at += target === "\\" ? 2 : 1;
      code = (target.toUpperCase().codePointAt(0) ?? 0) ^ 0x40;
    } else {
      const digits = NUMERIC_ESCAPES.get(letter);
      if (digits === undefined) return null;
      const run = digits.pattern.exec(this.source.slice(this.#at))?.[0] ?? "";
      if (run === "") return null;
      this.#at += run.length;
      code = Number.parseInt(run, digits.radix) % 256;
    }
    if (code > 0x7f) this.#fail(`\\${letter} escape above 0x7f is not supported`);
    return String.fromCharCode(code);
  }

  /**
   * Text up to an unescaped delimiter; `\<delimiter>` stands for the delimiter. In a
   * class that starts with `]` the backslash stays, as it is a member there.
   */
  #delimited(delimiter: string, unterminated: string, keepEscapes = false): string {
    let text = "";
    let classKind: "none" | "bracket first" | "other" = "none";
    for (;;) {
      const char = this.#take();
      if (char === "" || char === "\n") this.#fail(unterminated);
      if (char === delimiter) return text;
      if (!keepEscapes && char === "[" && classKind === "none") {
        classKind = "other";
        const first = ["]", "^]"].find((start) => this.source.startsWith(start, this.#at));
        text += char;
        if (first !== undefined && delimiter !== "]") {
          classKind = "bracket first";
          text += first;
          this.#at += first.length;
        }
        continue;
      }
      const member = classKind === "bracket first";
      const name = member && char === "[" ? /^:[a-z]+:\]/.exec(this.source.slice(this.#at)) : null;
      if (name !== null) {
        text += char + name[0];
        this.#at += name[0].length;
        continue;
      }
      if (char === "]") classKind = "none";
      if (char === "\\" && !(member && this.#peek() !== delimiter)) {
        const next = this.#take();
        if (next === "") this.#fail(unterminated);
        // Kept, `\x` after the delimiter `x` would start an escape of `replacementBytes`.
        const plain = next === delimiter && !member && (!keepEscapes || "acdforvx".includes(next));
        text += plain ? next : `\\${next}`;
        continue;
      }
      text += char;
    }
  }

  #regex(body: string, ignoreCase: boolean): SedPattern {
    if (body === "") this.#fail("no previous regular expression");
    const at = this.#at;
    let bytes: RegExp | null = null;
    return {
      text: this.#compile(body, ignoreCase, at),
      bytes: () => {
        // `s`: `.` matches a carriage return and a newline too, as in GNU sed.
        try {
          bytes ??= this.#compile(patternBytes(body), ignoreCase, at, "s");
        } catch (error) {
          if (!(error instanceof SedScriptError)) throw error;
          // The compiler's message quotes characters the script does not have.
          this.#fail(`no form of /${body}/ for a line that is not valid UTF-8`, at);
        }
        return bytes;
      },
    };
  }

  #compile(body: string, ignoreCase: boolean, at: number, extraFlags = ""): RegExp {
    try {
      const compiled = compilePatternSet([body], {
        dialect: this.extended ? "ere" : "bre",
        ignoreCase,
        wholeWord: false,
        wholeLine: false,
      });
      return new RegExp(compiled.source, compiled.flags.replace("g", extraFlags));
    } catch (error) {
      if (error instanceof PatternError) this.#fail(error.message, at);
      throw error;
    }
  }

  #skip(characters: string): void {
    while (this.#at < this.source.length && characters.includes(this.source.charAt(this.#at))) {
      this.#at++;
    }
  }

  #peek(): string {
    return this.source.charAt(this.#at);
  }

  #take(): string {
    const char = this.source.charAt(this.#at);
    if (char !== "") this.#at++;
    return char;
  }

  #fail(message: string, at = this.#at): never {
    throw new SedScriptError(`-e expression #${this.expression}, char ${at}: ${message}`);
  }
}

/** `&` is the match, `\1`–`\9` groups, `\n` and `\t` controls, `\x` the character. */
function replacementParts(source: string): ReplacementPart[] {
  const parts: ReplacementPart[] = [];
  let text = "";
  const flush = (): void => {
    if (text !== "") parts.push({ kind: "text", value: text });
    text = "";
  };
  for (let index = 0; index < source.length; index++) {
    const char = source.charAt(index);
    if (char === "&") {
      flush();
      parts.push({ kind: "group", index: 0 });
      continue;
    }
    if (char !== "\\" || index + 1 >= source.length) {
      text += char;
      continue;
    }
    const next = source.charAt(++index);
    if (/[0-9]/.test(next)) {
      flush();
      parts.push({ kind: "group", index: Number(next) });
    } else if (next === "n") {
      text += "\n";
    } else if (next === "t") {
      text += "\t";
    } else {
      text += next;
    }
  }
  flush();
  return parts;
}
