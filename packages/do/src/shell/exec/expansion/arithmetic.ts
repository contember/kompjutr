// Bash's integer arithmetic for `$((…))`: 64-bit two's-complement wrapping,
// C precedence, assignment operators, `++`/`--`, number bases, and variables
// whose values are themselves expressions. Like Bash it evaluates while it
// parses, so a short-circuited operand performs no assignment and no division
// check, and errors name the token Bash names. Clean room: built from Bash's
// observable behaviour and manual, not its sources.

import { isComputed } from "../../parse/braced.js";
import { parseConstant, power, type Token, tokenize, wrap } from "./arithmetic-tokens.js";

// Bash stops a variable chain at 1024 levels; each level here costs about 16
// JavaScript frames, so the chain stops sooner, with Bash's message.
const MAX_DEPTH = 128;
// Parentheses, unary and `**` chains, assignments, and `?:` recurse too; one
// count over them and variable levels keeps the evaluator off the stack limit.
const MAX_NESTING = 160;
const ASSIGNMENTS = new Set(["=", "*=", "/=", "%=", "+=", "-=", "<<=", ">>=", "&=", "^=", "|="]);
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
  return new Evaluator(expression, scope, 0, { levels: 0 }).run();
}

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
    /** Shared with the evaluators of variable values. */
    private readonly nesting: { levels: number },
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

  #nested(read: () => bigint): bigint {
    if (this.nesting.levels >= MAX_NESTING) {
      throw new ArithmeticRefusal(
        `arithmetic nested deeper than ${MAX_NESTING} levels is not supported`,
      );
    }
    this.nesting.levels++;
    try {
      return read();
    } finally {
      this.nesting.levels--;
    }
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
      refuseComputedName(target.text);
      // Bash reads the variable before it evaluates the right-hand side.
      const current = operator.text === "=" ? 0n : this.#variable(target.text);
      const right = this.#nested(() => this.#assignment());
      let value = right;
      if (operator.text !== "=") {
        // Bash names the last token read, not the start of the right-hand side.
        value = this.#binary(operator.text.slice(0, -1), current, right, this.#errorAt);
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
    if (this.#is(":") || this.#current().kind === "end") this.#fail("expression expected");
    if (condition === 0n) this.#noeval++;
    const chosen = this.#nested(() => this.#comma());
    if (condition === 0n) this.#noeval--;
    if (!this.#is(":")) this.#unexpected("`:' expected for conditional expression");
    this.#advance();
    if (this.#current().kind === "end") this.#fail("expression expected");
    if (condition !== 0n) this.#noeval++;
    const otherwise = this.#nested(() => this.#conditional());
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
    const exponent = this.#nested(() => this.#power());
    // Unlike division by 0, Bash checks this even in a short-circuited operand.
    if (exponent < 0n) this.#fail("exponent less than 0");
    return power(base, exponent);
  }

  #unary(): bigint {
    const token = this.#current();
    if (token.kind === "operator" && ["!", "~", "-", "+"].includes(token.text)) {
      this.#advance();
      const value = this.#nested(() => this.#unary());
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
      refuseComputedName(target.text);
      const value = wrap(this.#variable(target.text) + (token.text === "++" ? 1n : -1n));
      if (this.#noeval === 0) this.scope.assign(target.text, String(value));
      return value;
    }
    if (token.kind === "operator" && token.text === "(") {
      this.#advance();
      const value = this.#nested(() => this.#comma());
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
    refuseComputedName(name);
    if (this.#noeval > 0) return 0n;
    const value = this.scope.value(name);
    if (value === undefined && this.scope.nounset) {
      throw new ArithmeticError(`${name}: unbound variable`, true);
    }
    // Bash's blanks here are space, tab, and newline only; a `\r` is an error.
    if (value === undefined || /^[ \t\n]*$/.test(value)) return 0n;
    const decimal = /^[ \t\n]*(-?[1-9][0-9]{0,17})[ \t\n]*$/.exec(value)?.[1];
    if (decimal !== undefined) return BigInt(decimal);
    return this.#nested(() => new Evaluator(value, this.scope, this.depth + 1, this.nesting).run());
  }

  #number(token: Token): bigint {
    const value = parseConstant(token.text);
    if (typeof value === "bigint") return value;
    // Bash names the expression only up to the bad constant, and the constant.
    const shown = this.expression.slice(0, token.start + token.text.length);
    throw new ArithmeticError(`${shown}: ${value} (error token is "${token.text}")`);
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

/** Bash computes these on every read; read as stored they would be silently 0. */
function refuseComputedName(name: string): void {
  if (isComputed(name)) {
    throw new ArithmeticRefusal(`arithmetic on ${name} is not supported: bash computes it`);
  }
}
