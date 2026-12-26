// Tokens to a Script: statements joined by `&&`, `||`, `;`, or a newline, each
// a pipeline whose stages are simple commands or the admitted compound
// commands — `( … )`, `{ …; }`, `if`, `for … in`, and `case` (ADR-0027).
//
// Reserved words are recognized only where Bash recognizes them: as the first
// word of a command, `in` after `for NAME` or `case WORD`, and `esac` where a
// pattern may start. Everywhere else they are ordinary words, so
// `echo done }` prints both.

import {
  type CaseItem,
  type CaseTerminator,
  type Command,
  type CompoundCommand,
  type IfClause,
  type Pipeline,
  type Redirection,
  type Script,
  ShellSyntaxError,
  type Statement,
  type Word,
} from "./ast.js";
import { TokenCursor } from "./cursor.js";
import { tokenize, tokenizeSubstitution } from "./lexer.js";
import { checkNesting, NESTING_MAX, type Nest, type PartScan, tooDeep } from "./nesting.js";
import { parseRedirection, parseSimpleCommand } from "./simple.js";

export function parse(source: string): Script {
  const script = parseList(source, 0);
  checkNesting(script);
  return script;
}

function parseList(source: string, depth: number, memo: Memo = new Map()): Script {
  return new Parser(new TokenCursor(tokenize(source, nestAt(depth, memo)), source), depth).script();
}

/** Remembered `$((` readings: by source text, then by position, quoting, and depth. */
type Memo = Map<string, Map<string, { readonly scan: PartScan } | { readonly error: unknown }>>;

/** Substitutions are parsed as their words are read, one level deeper each. */
function nestAt(depth: number, memo: Memo): Nest {
  return {
    depth,
    enter: (offset) => {
      if (depth >= NESTING_MAX) throw tooDeep(offset);
      return nestAt(depth + 1, memo);
    },
    once: (source, start, quoted, read) => {
      let readings = memo.get(source);
      if (readings === undefined) {
        readings = new Map();
        memo.set(source, readings);
      }
      const key = `${start}:${quoted}:${depth}`;
      let remembered = readings.get(key);
      if (remembered === undefined) {
        try {
          remembered = { scan: read() };
        } catch (error) {
          remembered = { error };
        }
        readings.set(key, remembered);
      }
      if ("error" in remembered) throw remembered.error;
      return remembered.scan;
    },
    substitution: (source, start) => {
      const { tokens, end } = tokenizeSubstitution(source, start, nestAt(depth, memo));
      const body = new Parser(new TokenCursor(tokens, source), depth).script();
      refuseFileRead(body, tokens[0]?.offset ?? start);
      return { body, end };
    },
    backquoted: (text) => {
      const body = parseList(text, depth, memo);
      refuseFileRead(body, 0);
      return body;
    },
  };
}

/** Bash reads the file for `$(< file)`; a bare redirection here would print nothing. */
function refuseFileRead(body: Script, offset: number): void {
  const [only, ...others] = body.statements;
  const [command, ...stages] = only?.pipeline.commands ?? [];
  if (others.length > 0 || stages.length > 0 || command?.kind !== "SimpleCommand") return;
  if (command.words.length > 0 || !command.redirections.some(({ op }) => op === "<")) return;
  throw new ShellSyntaxError(
    "command substitution",
    "`$(< file)` is not supported; use `$(cat file)`",
    offset,
  );
}

/** Words that close a list: a list stops before them in command position. */
const CLOSERS = new Set(["then", "elif", "else", "fi", "do", "done", "}", "esac"]);

/** Bash keywords whose commands have no bounded execution here (ADR-0027). */
const REFUSED = new Set(["select", "time", "coproc"]);

const CASE_TERMINATORS: ReadonlySet<string> = new Set([";;", ";&", ";;&"]);

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Bash accepts more; these are the names a call can always reach as a word. */
const FUNCTION_NAME = /^[A-Za-z_][A-Za-z0-9_.:-]*$/;

/** `for NAME` without `in` iterates over `"$@"`. */
const ALL_POSITIONAL: Word = {
  kind: "Word",
  parts: [{ kind: "Parameter", name: "@", quoted: true }],
};

class Parser {
  /** Enclosing compound commands and substitutions, for the stack bound. */
  #depth: number;

  constructor(
    private readonly cursor: TokenCursor,
    depth: number,
  ) {
    this.#depth = depth;
  }

  script(): Script {
    const statements = this.#list();
    if (!this.cursor.done) throw this.cursor.unexpected();
    return { kind: "Script", statements };
  }

  /** Statements up to the end of input or a closing word or `)` in command position. */
  #list(): Statement[] {
    const statements: Statement[] = [];
    this.cursor.skipNewlines();
    while (!this.cursor.done && !this.#atListEnd()) {
      const pipeline = this.#pipeline();
      const connector = this.#connector();
      statements.push({ kind: "Statement", pipeline, connector });
      if (connector === null) break;
    }
    return statements;
  }

  /** A list that Bash requires to hold at least one command. */
  #body(): Statement[] {
    const statements = this.#list();
    if (statements.length === 0) throw this.cursor.unexpected();
    return statements;
  }

  #atListEnd(): boolean {
    const operator = this.cursor.peekOperator();
    if (operator === ")" || (operator !== null && CASE_TERMINATORS.has(operator))) return true;
    const keyword = this.cursor.peekKeyword();
    return keyword !== null && CLOSERS.has(keyword);
  }

  /** A newline separates statements exactly as `;` does. */
  #connector(): "&&" | "||" | ";" | null {
    const token = this.cursor.peek();
    let connector: "&&" | "||" | ";";
    if (token?.type === "newline") {
      connector = ";";
    } else if (
      token?.type === "op" &&
      (token.value === "&&" || token.value === "||" || token.value === ";")
    ) {
      connector = token.value;
    } else {
      return null;
    }
    this.cursor.advance();
    this.cursor.skipNewlines();
    if (!this.cursor.done && !this.#atListEnd()) return connector;
    if (connector !== ";") {
      throw new ShellSyntaxError(
        "statement",
        `expected a command after \`${connector}\``,
        token.offset,
      );
    }
    // A trailing `;` or newline ends the list rather than promising another statement.
    return null;
  }

  #pipeline(): Pipeline {
    let negated = false;
    while (this.cursor.peekKeyword() === "!") {
      negated = !negated;
      this.cursor.advance();
    }
    const commands: Command[] = [this.#command()];
    while (this.cursor.peekOperator() === "|") {
      this.cursor.advance();
      this.cursor.skipNewlines();
      commands.push(this.#command());
    }
    return { kind: "Pipeline", commands, negated };
  }

  #command(): Command {
    const start = this.cursor.offset();
    // A top-level command is level 0; each enclosing construct adds one.
    if (this.#depth > NESTING_MAX) throw tooDeep(start);
    this.#depth++;
    try {
      return this.#nestedCommand(start);
    } finally {
      this.#depth--;
    }
  }

  #nestedCommand(start: number): Command {
    const line = this.cursor.lineAt(start);
    if (this.cursor.peekOperator() === "(") {
      this.cursor.advance();
      const body = this.#body();
      this.#expectOperator(")");
      return { kind: "Subshell", body, ...this.#trailing(line) };
    }

    const keyword = this.cursor.peekKeyword();
    if (keyword === "{") {
      this.cursor.advance();
      const body = this.#body();
      this.#expectKeyword("}");
      return { kind: "Group", body, ...this.#trailing(line) };
    }
    if (keyword === "if") return this.#if(line);
    if (keyword === "for") return this.#for(line, start);
    if (keyword === "case") return this.#case(line);
    if (keyword === "while" || keyword === "until") return this.#loop(line, keyword);
    if (keyword === "function") return this.#function(line, start, true);
    if (keyword !== null && this.cursor.peekAt(1)?.type === "op") {
      const next = this.cursor.peekAt(1);
      if (next?.type === "op" && next.value === "(") return this.#function(line, start, false);
    }
    if (keyword !== null && CLOSERS.has(keyword)) throw this.cursor.unexpected();
    if (keyword !== null && REFUSED.has(keyword)) {
      throw new ShellSyntaxError(`\`${keyword}\``, `\`${keyword}\` is not supported`, start);
    }
    return parseSimpleCommand(this.cursor);
  }

  #if(line: number): CompoundCommand {
    this.cursor.advance();
    const clauses: IfClause[] = [this.#clause()];
    let otherwise: Statement[] | null = null;
    for (;;) {
      const keyword = this.cursor.peekKeyword();
      if (keyword === "elif") {
        this.cursor.advance();
        clauses.push(this.#clause());
        continue;
      }
      if (keyword === "else") {
        this.cursor.advance();
        otherwise = this.#body();
      }
      this.#expectKeyword("fi");
      return { kind: "If", clauses, otherwise, ...this.#trailing(line) };
    }
  }

  #clause(): IfClause {
    const condition = this.#body();
    this.#expectKeyword("then");
    return { condition, body: this.#body() };
  }

  #for(line: number, start: number): CompoundCommand {
    this.cursor.advance();
    const name = this.cursor.peekKeyword();
    if (name === null || !IDENTIFIER.test(name)) {
      if (this.cursor.peek()?.type !== "word") throw this.cursor.unexpected();
      throw new ShellSyntaxError("`for`", "`for` needs a variable name", start);
    }
    this.cursor.advance();
    let words: Word[] = [ALL_POSITIONAL];
    if (this.cursor.peekOperator() === ";") {
      this.cursor.advance();
      this.cursor.skipNewlines();
    } else {
      this.cursor.skipNewlines();
      if (this.cursor.peekKeyword() === "in") words = this.#forWords();
    }
    this.#expectKeyword("do");
    const body = this.#body();
    this.#expectKeyword("done");
    return { kind: "For", name, words, body, ...this.#trailing(line) };
  }

  #loop(line: number, keyword: "while" | "until"): CompoundCommand {
    this.cursor.advance();
    const condition = this.#body();
    this.#expectKeyword("do");
    const body = this.#body();
    this.#expectKeyword("done");
    const kind = keyword === "while" ? "While" : "Until";
    return { kind, condition, body, ...this.#trailing(line) };
  }

  /** `NAME ( ) BODY`, or `function NAME [( )] BODY` when `keyword`. */
  #function(line: number, start: number, keyword: boolean): CompoundCommand {
    if (keyword) this.cursor.advance();
    const name = this.cursor.peekKeyword();
    if (name === null) throw this.cursor.unexpected();
    if (!FUNCTION_NAME.test(name)) {
      throw new ShellSyntaxError(
        "function definition",
        `function name \`${name}' is not supported`,
        start,
      );
    }
    this.cursor.advance();
    // After `function NAME`, a `(` not followed by `)` opens a subshell body.
    const after = this.cursor.peekAt(1);
    const closes = after?.type === "op" && after.value === ")";
    if (!keyword || (this.cursor.peekOperator() === "(" && closes)) {
      this.#expectOperator("(");
      this.#expectOperator(")");
    }
    this.cursor.skipNewlines();
    const body = this.#command();
    if (body.kind === "SimpleCommand" || body.kind === "Function") {
      throw new ShellSyntaxError(
        "function definition",
        "function definition: the body must be a compound command",
        start,
      );
    }
    return { kind: "Function", name, body, redirections: [], line };
  }

  /** The words after `in`, through the `;` or newline that ends them. */
  #forWords(): Word[] {
    this.cursor.advance();
    const words: Word[] = [];
    for (let token = this.cursor.peek(); token?.type === "word"; token = this.cursor.peek()) {
      words.push(token.word);
      this.cursor.advance();
    }
    const separator = this.cursor.peek();
    if (separator?.type !== "newline" && this.cursor.peekOperator() !== ";") {
      throw this.cursor.unexpected();
    }
    this.cursor.advance();
    this.cursor.skipNewlines();
    return words;
  }

  #case(line: number): CompoundCommand {
    this.cursor.advance();
    const subject = this.cursor.peek();
    if (subject?.type !== "word") throw this.cursor.unexpected();
    this.cursor.advance();
    this.cursor.skipNewlines();
    this.#expectKeyword("in");
    this.cursor.skipNewlines();
    const items: CaseItem[] = [];
    while (this.cursor.peekKeyword() !== "esac") {
      if (this.cursor.peekOperator() === "(") this.cursor.advance();
      const patterns: Word[] = [this.#pattern()];
      while (this.cursor.peekOperator() === "|") {
        this.cursor.advance();
        patterns.push(this.#pattern());
      }
      this.#expectOperator(")");
      const body = this.#list();
      const operator = this.cursor.peekOperator();
      let terminator: CaseTerminator = ";;";
      if (operator === ";;" || operator === ";&" || operator === ";;&") {
        terminator = operator;
        this.cursor.advance();
      } else if (this.cursor.peekKeyword() !== "esac") {
        throw this.#missing("`esac`");
      }
      items.push({ patterns, body, terminator });
      this.cursor.skipNewlines();
    }
    this.cursor.advance();
    return { kind: "Case", word: subject.word, items, ...this.#trailing(line) };
  }

  #pattern(): Word {
    const token = this.cursor.peek();
    if (token?.type !== "word") throw this.cursor.unexpected();
    this.cursor.advance();
    return token.word;
  }

  /** Redirections after a compound command; a further word is a syntax error. */
  #trailing(line: number): { redirections: Redirection[]; line: number } {
    const redirections: Redirection[] = [];
    for (let next = parseRedirection(this.cursor); next !== null; ) {
      redirections.push(...next);
      next = parseRedirection(this.cursor);
    }
    const token = this.cursor.peek();
    if (token?.type === "word" || this.cursor.peekOperator() === "(") {
      throw this.cursor.unexpected();
    }
    return { redirections, line };
  }

  #expectKeyword(keyword: string): void {
    if (this.cursor.peekKeyword() !== keyword) throw this.#missing(`\`${keyword}\``);
    this.cursor.advance();
  }

  #expectOperator(operator: "(" | ")"): void {
    if (this.cursor.peekOperator() !== operator) throw this.#missing(`\`${operator}\``);
    this.cursor.advance();
  }

  #missing(expected: string): ShellSyntaxError {
    if (!this.cursor.done) return this.cursor.unexpected();
    return new ShellSyntaxError(
      "syntax",
      `syntax error: unexpected end of input, expected ${expected}`,
      this.cursor.offset(),
    );
  }
}
