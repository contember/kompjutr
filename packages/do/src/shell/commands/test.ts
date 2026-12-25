// `test` and `[`. Dispatch follows POSIX by argument count, as Bash does, so
// `test -f` is a non-empty string and `test ! -f x` negates a file test.
// Longer expressions use Bash's grammar: `-o` below `-a` below `!` and
// parentheses. The few file tests without a meaning here fail by name
// instead of answering.
// Each file test is one stat.

import type { Stat } from "../../fs/types.js";
import { empty, encode } from "../exec/bytes.js";
import {
  type Command,
  type CommandContext,
  type CommandResult,
  DEV_NULL,
  result,
} from "../exec/context.js";
import { asksForDirectory, resolveName } from "../exec/files/directory.js";
import { isFilesystemError } from "../exec/redirections.js";

/** A malformed or refused expression: status 2, as distinct from false. */
class TestError extends Error {}

const FILE_TESTS = new Set(["-e", "-f", "-d", "-s", "-L", "-h", "-r", "-w", "-x"]);
const STRING_TESTS = new Set(["-n", "-z"]);
const UNSUPPORTED_UNARY = new Set([
  "-a",
  "-b",
  "-c",
  "-g",
  "-G",
  "-k",
  "-N",
  "-O",
  "-p",
  "-S",
  "-t",
  "-u",
  "-v",
  "-R",
]);
// The filesystem serves `/dev/null` as an empty file; to test it is the
// character device Bash sees.
const DEV_NULL_TESTS: ReadonlyMap<string, boolean> = new Map([
  ["-e", true],
  ["-c", true],
  ["-r", true],
  ["-w", true],
  ["-f", false],
  ["-d", false],
  ["-s", false],
  ["-L", false],
  ["-h", false],
  ["-x", false],
  ["-b", false],
  ["-p", false],
  ["-S", false],
]);
const STRING_COMPARISONS = new Set(["=", "==", "!="]);
const INTEGER_COMPARISONS = new Set(["-eq", "-ne", "-lt", "-le", "-gt", "-ge"]);
const UNSUPPORTED_BINARY = new Set(["-nt", "-ot", "-ef", "<", ">"]);

export const test: Command = (context) => evaluate(context, "test", context.argv);

export const bracket: Command = (context) => {
  const last = context.argv[context.argv.length - 1];
  if (last !== "]") return usage(context, "[", "missing `]'");
  return evaluate(context, "[", context.argv.slice(0, -1));
};

function evaluate(context: CommandContext, name: string, args: readonly string[]): CommandResult {
  try {
    return result(empty(), expression(context, args) ? 0 : 1);
  } catch (error) {
    if (error instanceof TestError) return usage(context, name, error.message);
    throw error;
  }
}

/** A Bash builtin's diagnostic, which names the script line. */
function usage(context: CommandContext, name: string, message: string): CommandResult {
  context.diagnostic(encode(`${context.location}: ${name}: ${message}\n`));
  return result(empty(), 2);
}

function expression(context: CommandContext, args: readonly string[]): boolean {
  const [first = "", second = "", third = ""] = args;
  switch (args.length) {
    case 0:
      return false;
    case 1:
      return first !== "";
    case 2:
      if (first === "!") return second === "";
      return unary(context, first, second);
    case 3:
      if (isBinaryOperator(second)) return binary(first, second, third);
      if (first === "!") return !expression(context, args.slice(1));
      if (first === "(" && third === ")") return second !== "";
      throw new TestError(`${second}: binary operator expected`);
    case 4:
      if (first === "!") return !expression(context, args.slice(1));
      if (first === "(" && args[3] === ")") return expression(context, args.slice(1, 3));
      return new Expression(context, args).evaluate();
    default:
      return new Expression(context, args).evaluate();
  }
}

/** Bash's `test` grammar beyond four arguments: or := and (-o and)*, and := term (-a term)*. */
class Expression {
  #index = 0;

  constructor(
    private readonly context: CommandContext,
    private readonly args: readonly string[],
  ) {}

  evaluate(): boolean {
    const value = this.#or();
    const extra = this.args[this.#index];
    if (extra !== undefined) throw new TestError("too many arguments");
    return value;
  }

  #or(): boolean {
    let value = this.#and();
    while (this.args[this.#index] === "-o") {
      this.#index++;
      const right = this.#and();
      value = value || right;
    }
    return value;
  }

  #and(): boolean {
    let value = this.#term();
    while (this.args[this.#index] === "-a") {
      this.#index++;
      const right = this.#term();
      value = value && right;
    }
    return value;
  }

  #term(): boolean {
    const token = this.args[this.#index];
    if (token === undefined) throw new TestError("argument expected");
    this.#index++;
    if (token === "!") return !this.#term();
    if (token === "(") {
      const value = this.#or();
      if (this.args[this.#index] !== ")") throw new TestError("`)' expected");
      this.#index++;
      return value;
    }
    const operator = this.args[this.#index];
    const right = this.args[this.#index + 1];
    if (
      operator !== undefined &&
      right !== undefined &&
      operator !== "-a" &&
      operator !== "-o" &&
      isBinaryOperator(operator)
    ) {
      this.#index += 2;
      return binary(token, operator, right);
    }
    const isUnary =
      FILE_TESTS.has(token) || STRING_TESTS.has(token) || UNSUPPORTED_UNARY.has(token);
    if (isUnary && operator !== undefined) {
      this.#index++;
      return unary(this.context, token, operator);
    }
    return token !== "";
  }
}

function unary(context: CommandContext, operator: string, operand: string): boolean {
  if (STRING_TESTS.has(operator)) return operator === "-n" ? operand !== "" : operand === "";
  const deviceAnswer = operand === "" ? undefined : DEV_NULL_TESTS.get(operator);
  if (deviceAnswer !== undefined && resolveName(context, operand) === DEV_NULL) return deviceAnswer;
  if (FILE_TESTS.has(operator)) return fileTest(context, operator, operand);
  if (UNSUPPORTED_UNARY.has(operator)) throw new TestError(`${operator} is not supported`);
  throw new TestError(`${operator}: unary operator expected`);
}

function fileTest(context: CommandContext, operator: string, operand: string): boolean {
  if (operand === "") return false;
  const path = resolveName(context, operand);
  const link = operator === "-L" || operator === "-h";
  const isSpelledOut = asksForDirectory(operand);
  const stat = statOrNull(() =>
    link && !isSpelledOut ? context.fs.stat(path) : context.fs.statTarget(path),
  );
  if (stat === null || (isSpelledOut && stat.type !== "dir")) return false;
  switch (operator) {
    case "-f":
      return stat.type === "file";
    case "-d":
      return stat.type === "dir";
    case "-s":
      return stat.size > 0;
    case "-L":
    case "-h":
      return stat.type === "symlink";
    case "-r":
      return (stat.mode & 0o400) !== 0;
    case "-w":
      return (stat.mode & 0o200) !== 0;
    case "-x":
      return (stat.mode & 0o100) !== 0;
    default:
      return true;
  }
}

function statOrNull(read: () => Stat | null): Stat | null {
  try {
    return read();
  } catch (error) {
    // A path through a regular file is "not there" to test, as ENOTDIR is to Bash.
    if (isFilesystemError(error)) return null;
    throw error;
  }
}

function isBinaryOperator(value: string): boolean {
  return (
    STRING_COMPARISONS.has(value) ||
    INTEGER_COMPARISONS.has(value) ||
    UNSUPPORTED_BINARY.has(value) ||
    value === "-a" ||
    value === "-o"
  );
}

function binary(left: string, operator: string, right: string): boolean {
  if (operator === "=" || operator === "==") return left === right;
  if (operator === "!=") return left !== right;
  if (operator === "-a") return left !== "" && right !== "";
  if (operator === "-o") return left !== "" || right !== "";
  if (INTEGER_COMPARISONS.has(operator)) {
    const a = integer(left);
    const b = integer(right);
    switch (operator) {
      case "-eq":
        return a === b;
      case "-ne":
        return a !== b;
      case "-lt":
        return a < b;
      case "-le":
        return a <= b;
      case "-gt":
        return a > b;
      default:
        return a >= b;
    }
  }
  throw new TestError(`${operator} is not supported`);
}

function integer(value: string): bigint {
  const trimmed = value.trim();
  if (!/^[+-]?[0-9]+$/.test(trimmed)) throw new TestError(`${value}: integer expression expected`);
  return BigInt(trimmed);
}
