// Bash's integer arithmetic for `$((…))`: 64-bit two's-complement wrapping,
// C precedence, assignment operators, `++`/`--`, number bases, and variables
// whose values are themselves expressions. Like Bash it evaluates while it
// parses, so a short-circuited operand performs no assignment and no division
// check, and errors name the token Bash names. Clean room: built from Bash's
// observable behaviour and manual, not its sources.

// Bash stops a variable chain at 1024 levels; each level here costs about 16
// JavaScript frames, so the chain stops sooner, with Bash's message.
const MAX_DEPTH = 128;
const ASSIGNMENTS = new Set(["=", "*=", "/=", "%=", "+=", "-=", "<<=", ">>=", "&=", "^=", "|="]);
const OPERATORS = [
  "<<=",
  ">>=",
  "**",
  "<<",
  ">>",
  "<=",
  ">=",
  "==",
  "!=",
  "&&",
  "||",
  "*=",
  "/=",
  "%=",
  "+=",
  "-=",
  "&=",
  "^=",
  "|=",
];

export interface ArithmeticScope {
  /** A set variable's value, or undefined when it is unset. */
  value(name: string): string | undefined;
  assign(name: string, value: string): void;
  /** `set -u`: reading an unset variable fails. */
  readonly nounset: boolean;
}

/**
 * An expression Bash would refuse; the message is Bash's, without its
 * `bash: line N:` prefix. `unbound` marks a `set -u` failure, which Bash
 * treats as a parameter error rather than an arithmetic one.
 */
export class ArithmeticError extends Error {
  constructor(
    message: string,
    readonly unbound = false,
  ) {
    super(message);
    this.name = "ArithmeticError";
  }
}

/** Arrays have no storage here, so `name[…]` is refused rather than read as 0. */
export class ArithmeticRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArithmeticRefusal";
  }
}

export function evaluateArithmetic(expression: string, scope: ArithmeticScope): bigint {
  return new Evaluator(expression, scope, 0).run();
}

type Token =
  | { readonly kind: "number" | "name" | "operator"; readonly text: string; readonly start: number }
  | { readonly kind: "end"; readonly text: ""; readonly start: number };

const wrap = (value: bigint): bigint => BigInt.asIntN(64, value);
const truth = (value: boolean): bigint => (value ? 1n : 0n);

class Evaluator {
  readonly #tokens: Token[];
  #at = 0;
  /** Where Bash's error token starts: the last token read that was not the end. */
  #errorAt = 0;
  /** Inside a short-circuited operand: no assignment, no division check. */
  #noeval = 0;

  /** Bash drops leading blanks before it reads, so its diagnostics show none. */
  private readonly expression: string;

  constructor(
    expression: string,
    private readonly scope: ArithmeticScope,
    private readonly depth: number,
  ) {
    this.expression = expression.replace(/^[ \t\n]+/, "");
    this.#tokens = tokenize(this.expression);
    this.#errorAt = this.#current().kind === "end" ? 0 : this.#current().start;
  }

  run(): bigint {
    if (this.depth > MAX_DEPTH) this.#fail("expression recursion level exceeded");
    if (this.#current().kind === "end") return 0n;
    const value = this.#comma();
    if (this.#current().kind !== "end") this.#unexpected("syntax error in expression");
    return value;
  }

  #current(): Token {
    return this.#tokens[this.#at] ?? { kind: "end", text: "", start: this.expression.length };
  }

  #peek(offset: number): Token {
    return (
      this.#tokens[this.#at + offset] ?? { kind: "end", text: "", start: this.expression.length }
    );
  }

  #advance(): void {
    this.#at++;
    if (this.#current().kind !== "end") this.#errorAt = this.#current().start;
  }

  #is(text: string): boolean {
    const token = this.#current();
    return token.kind === "operator" && token.text === text;
  }

  #fail(message: string, at = this.#errorAt): never {
    throw new ArithmeticError(
      `${this.expression}: ${message} (error token is "${this.expression.slice(at)}")`,
    );
  }

  #comma(): bigint {
    let value = this.#assignment();
    while (this.#is(",")) {
      this.#advance();
      value = this.#assignment();
    }
    return value;
  }

  #assignment(): bigint {
    const target = this.#current();
    const operator = this.#peek(1);
    if (target.kind === "name" && operator.kind === "operator" && ASSIGNMENTS.has(operator.text)) {
      this.#advance();
      this.#advance();
      const rightAt = this.#errorAt;
      const right = this.#assignment();
      let value = right;
      if (operator.text !== "=") {
        const current = this.#variable(target.text);
        value = this.#binary(operator.text.slice(0, -1), current, right, rightAt);
      }
      if (this.#noeval === 0) this.scope.assign(target.text, String(value));
      return value;
    }
    const value = this.#conditional();
    if (this.#current().kind === "operator" && ASSIGNMENTS.has(this.#current().text)) {
      this.#fail("attempted assignment to non-variable");
    }
    return value;
  }

  #conditional(): bigint {
    const condition = this.#logicalOr();
    if (!this.#is("?")) return condition;
    this.#advance();
    if (this.#is(":")) this.#fail("expression expected");
    if (condition === 0n) this.#noeval++;
    const chosen = this.#comma();
    if (condition === 0n) this.#noeval--;
    if (!this.#is(":")) this.#unexpected("`:' expected for conditional expression");
    this.#advance();
    if (condition !== 0n) this.#noeval++;
    const otherwise = this.#conditional();
    if (condition !== 0n) this.#noeval--;
    return condition !== 0n ? chosen : otherwise;
  }

  #logicalOr(): bigint {
    let left = this.#logicalAnd();
    while (this.#is("||")) {
      this.#advance();
      const skip = left !== 0n;
      if (skip) this.#noeval++;
      const right = this.#logicalAnd();
      if (skip) this.#noeval--;
      left = truth(left !== 0n || right !== 0n);
    }
    return left;
  }

  #logicalAnd(): bigint {
    let left = this.#level(0);
    while (this.#is("&&")) {
      this.#advance();
      const skip = left === 0n;
      if (skip) this.#noeval++;
      const right = this.#level(0);
      if (skip) this.#noeval--;
      left = truth(left !== 0n && right !== 0n);
    }
    return left;
  }

  /** The left-associative binary levels from `|` down to `* / %`. */
  #level(index: number): bigint {
    const operators = LEVELS[index];
    if (operators === undefined) return this.#power();
    let left = this.#level(index + 1);
    for (;;) {
      const token = this.#current();
      if (token.kind !== "operator" || !operators.includes(token.text)) return left;
      this.#advance();
      const rightAt = this.#errorAt;
      const right = this.#level(index + 1);
      left = this.#binary(token.text, left, right, rightAt);
    }
  }

  #binary(operator: string, left: bigint, right: bigint, rightAt: number): bigint {
    switch (operator) {
      case "|":
        return wrap(left | right);
      case "^":
        return wrap(left ^ right);
      case "&":
        return wrap(left & right);
      case "==":
        return truth(left === right);
      case "!=":
        return truth(left !== right);
      case "<":
        return truth(left < right);
      case ">":
        return truth(left > right);
      case "<=":
        return truth(left <= right);
      case ">=":
        return truth(left >= right);
      case "<<":
        return wrap(left << (right & 63n));
      case ">>":
        return wrap(left >> (right & 63n));
      case "+":
        return wrap(left + right);
      case "-":
        return wrap(left - right);
      case "*":
        return wrap(left * right);
      default: {
        if (right === 0n) {
          if (this.#noeval > 0) return 0n;
          this.#fail("division by 0", rightAt);
        }
        return wrap(operator === "/" ? left / right : left % right);
      }
    }
  }

  #power(): bigint {
    const base = this.#unary();
    if (!this.#is("**")) return base;
    this.#advance();
    const exponent = this.#power();
    if (exponent < 0n) {
      if (this.#noeval > 0) return 0n;
      this.#fail("exponent less than 0");
    }
    return power(base, exponent);
  }

  #unary(): bigint {
    const token = this.#current();
    if (token.kind === "operator" && ["!", "~", "-", "+"].includes(token.text)) {
      this.#advance();
      const value = this.#unary();
      if (token.text === "!") return truth(value === 0n);
      if (token.text === "~") return wrap(~value);
      return token.text === "-" ? wrap(-value) : value;
    }
    return this.#primary();
  }

  #primary(): bigint {
    const token = this.#current();
    if (token.kind === "operator" && (token.text === "++" || token.text === "--")) {
      this.#advance();
      const target = this.#current();
      if (target.kind !== "name") {
        this.#fail("identifier expected after pre-increment or pre-decrement");
      }
      this.#advance();
      const value = wrap(this.#variable(target.text) + (token.text === "++" ? 1n : -1n));
      if (this.#noeval === 0) this.scope.assign(target.text, String(value));
      return value;
    }
    if (token.kind === "operator" && token.text === "(") {
      this.#advance();
      const value = this.#comma();
      if (!this.#is(")")) this.#unexpected("missing `)'");
      this.#advance();
      return value;
    }
    if (token.kind === "number") {
      const value = this.#number(token);
      this.#advance();
      return value;
    }
    if (token.kind === "name") {
      if (this.expression.charAt(token.start + token.text.length) === "[") {
        throw new ArithmeticRefusal(`array subscript in ${token.text}[…] is not supported`);
      }
      const value = this.#variable(token.text);
      this.#advance();
      const after = this.#current();
      if (after.kind === "operator" && (after.text === "++" || after.text === "--")) {
        this.#advance();
        const next = wrap(value + (after.text === "++" ? 1n : -1n));
        if (this.#noeval === 0) this.scope.assign(token.text, String(next));
        return value;
      }
      return value;
    }
    this.#fail("syntax error: operand expected");
  }

  /** After an operand, a character that is no operator at all is Bash's "invalid arithmetic operator". */
  #unexpected(message: string): never {
    const token = this.#current();
    if (token.kind === "operator" && !KNOWN.has(token.text)) {
      this.#fail("syntax error: invalid arithmetic operator");
    }
    this.#fail(message);
  }

  /** A variable's value, itself evaluated as an expression; unset or empty is 0. */
  #variable(name: string): bigint {
    if (this.#noeval > 0) return 0n;
    const value = this.scope.value(name);
    if (value === undefined && this.scope.nounset) {
      throw new ArithmeticError(`${name}: unbound variable`, true);
    }
    if (value === undefined || value.trim() === "") return 0n;
    if (/^\s*-?[1-9][0-9]{0,17}\s*$/.test(value)) return BigInt(value.trim());
    return new Evaluator(value, this.scope, this.depth + 1).run();
  }

  /** A constant: decimal, `0` octal, `0x` hex, or `BASE#digits` with bases 2 to 64. */
  #number(token: Token): bigint {
    const text = token.text;
    // Bash names the expression only up to the bad constant, and the constant.
    const fail = (message: string): never => {
      const shown = this.expression.slice(0, token.start + text.length);
      throw new ArithmeticError(`${shown}: ${message} (error token is "${text}")`);
    };
    let base = 10n;
    let rest = text;
    let foundBase = false;
    if (rest.startsWith("0")) {
      rest = rest.slice(1);
      if (rest === "") return 0n;
      if (rest.startsWith("x") || rest.startsWith("X")) {
        base = 16n;
        rest = rest.slice(1);
      } else {
        base = 8n;
      }
      foundBase = true;
    }
    let value = 0n;
    for (let index = 0; index < rest.length; index++) {
      const char = rest.charAt(index);
      if (char === "#") {
        if (foundBase) fail("invalid number");
        if (value < 2n || value > 64n) fail("invalid arithmetic base");
        base = value;
        value = 0n;
        foundBase = true;
        if (!/^[A-Za-z0-9@_]$/.test(rest.charAt(index + 1))) fail("invalid integer constant");
        continue;
      }
      const digit = digitValue(char, base);
      if (digit >= base) fail("value too great for base");
      value = wrap(value * base + digit);
    }
    return value;
  }
}

/** Binary levels, loosest first, between `&&` and `**`. */
const LEVELS: ReadonlyArray<readonly string[]> = [
  ["|"],
  ["^"],
  ["&"],
  ["==", "!="],
  ["<", ">", "<=", ">="],
  ["<<", ">>"],
  ["+", "-"],
  ["*", "/", "%"],
];

const KNOWN = new Set([
  ...LEVELS.flat(),
  ...ASSIGNMENTS,
  "**",
  "&&",
  "||",
  "?",
  ":",
  ",",
  "(",
  ")",
  "!",
  "~",
  "++",
  "--",
]);

function digitValue(char: string, base: bigint): bigint {
  const code = char.charCodeAt(0);
  if (char >= "0" && char <= "9") return BigInt(code - 48);
  if (char >= "a" && char <= "z") return BigInt(code - 97 + 10);
  if (char >= "A" && char <= "Z") return BigInt(code - 65 + (base <= 36n ? 10 : 36));
  if (char === "@") return 62n;
  return 63n;
}

/** Square-and-multiply under the 64-bit wrap, so a huge exponent costs 64 steps. */
function power(base: bigint, exponent: bigint): bigint {
  let result = 1n;
  let factor = base;
  let remaining = exponent;
  while (remaining > 0n) {
    if ((remaining & 1n) === 1n) result = wrap(result * factor);
    factor = wrap(factor * factor);
    remaining >>= 1n;
  }
  return result;
}

function tokenize(expression: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < expression.length) {
    const char = expression.charAt(index);
    if (char === " " || char === "\t" || char === "\n") {
      index++;
      continue;
    }
    const start = index;
    if (/[0-9]/.test(char)) {
      while (/[A-Za-z0-9#@_]/.test(expression.charAt(index))) index++;
      tokens.push({ kind: "number", text: expression.slice(start, index), start });
      continue;
    }
    if (/[A-Za-z_]/.test(char)) {
      while (/[A-Za-z0-9_]/.test(expression.charAt(index))) index++;
      tokens.push({ kind: "name", text: expression.slice(start, index), start });
      continue;
    }
    const previous = tokens.at(-1);
    const pair = expression.slice(index, index + 2);
    if (pair === "++" || pair === "--") {
      // After a name it is a postfix step; before one a prefix step; otherwise two signs.
      const after = expression
        .slice(index + 2)
        .trimStart()
        .charAt(0);
      if (previous?.kind === "name" || /[A-Za-z_]/.test(after)) {
        tokens.push({ kind: "operator", text: pair, start });
        index += 2;
        continue;
      }
    }
    const operator = OPERATORS.find((candidate) => expression.startsWith(candidate, index));
    const text = operator ?? char;
    tokens.push({ kind: "operator", text, start });
    index += text.length;
  }
  return tokens;
}
