// The grammar, sized from evidence rather than from bash.
//
// 614 real agent command lines were parsed through a full bash grammar and
// the node kinds it emitted were counted: of ~80 kinds, 11 covered 613 of
// them. Those 11 are below, plus here-documents, which agents use to write
// files, word expansions (tilde, braces, command substitution, `$(( … ))`,
// `$'…'`, the `${…}` operators), and the compound commands whose execution is
// bounded: subshells, groups, `if`, `for`, `while`, `until`, `case`, and
// function definitions (ADR-0027). Everything else — `((…))`, process
// substitution, `[[ ]]` — is rejected by name rather than half-implemented,
// because a construct that parses and then means something slightly different
// is worse than one that does not parse at all. See
// docs/archive/plans/shell.md §1.2.

/**
 * A word is a sequence of parts, not a string: `"a b"*.ts` is one word made
 * of a quoted part and a glob, and only the second may match paths. Joining
 * them early would lose exactly the distinction the planner needs.
 */
export type WordPart =
  | { readonly kind: "Literal"; readonly value: string }
  | { readonly kind: "SingleQuoted"; readonly value: string }
  | { readonly kind: "DoubleQuoted"; readonly value: string }
  | { readonly kind: "Escaped"; readonly value: string }
  /** `$NAME`, `$?`, a positional `$1` or `${10}`, `$#`, `$@`, or `$*`. */
  | { readonly kind: "Parameter"; readonly name: string; readonly quoted: boolean }
  /** `${#NAME}`. */
  | { readonly kind: "ParameterLength"; readonly name: string; readonly quoted: boolean }
  | ParameterOperation
  /** `$(( … ))`: the expression text, expanded as in double quotes, then evaluated. */
  | {
      readonly kind: "Arithmetic";
      readonly parts: readonly WordPart[];
      readonly quoted: boolean;
      readonly offset: number;
    }
  /** `$( … )` or a backquoted command, parsed when the word is read. */
  | {
      readonly kind: "CommandSubstitution";
      readonly body: Script;
      readonly quoted: boolean;
      /** Where `$(` or the backquote stands in the text the word was read from. */
      readonly offset: number;
    }
  /** An unquoted `*`, `?` or `[...]`. Quoted ones are `Literal`. */
  | { readonly kind: "Glob"; readonly value: string };

/** A leading `:` also treats an empty value as unset. */
export type ParameterOperator = "-" | ":-" | "+" | ":+" | "=" | ":=" | "?" | ":?";

/** `${NAME#pattern}` and its siblings: remove a matching prefix or suffix. */
export type TrimOperator = "#" | "##" | "%" | "%%";

/** `${NAME/pattern/string}`: the first match, every match, a prefix, or a suffix. */
export type ReplaceOperator = "/" | "//" | "/#" | "/%";

/** `${NAME^pattern}` and its siblings: the first or every matching character. */
export type CaseOperator = "^" | "^^" | "," | ",,";

interface ParameterOperationBase {
  readonly kind: "ParameterOperation";
  readonly name: string;
  readonly quoted: boolean;
  /** Where `$` stands in the text the word was read from. */
  readonly offset: number;
}

/**
 * A `${NAME…}` operator with a word. A default operator's `word` is read in
 * the quote context of the expansion: inside double quotes every part of it
 * is quoted. A pattern or replacement is read as unquoted text everywhere, as
 * Bash reads it, and a substring's offset and length are arithmetic text.
 */
export type ParameterOperation =
  | (ParameterOperationBase & {
      readonly operator: ParameterOperator;
      readonly word: readonly WordPart[];
    })
  | (ParameterOperationBase & {
      readonly operator: TrimOperator | CaseOperator;
      /** The pattern. */
      readonly word: readonly WordPart[];
    })
  | (ParameterOperationBase & {
      readonly operator: ReplaceOperator;
      /** The pattern. */
      readonly word: readonly WordPart[];
      /** Null when the `/` before the string is absent: the match is deleted. */
      readonly replacement: readonly WordPart[] | null;
    })
  | (ParameterOperationBase & {
      readonly operator: ":";
      /** The offset. */
      readonly word: readonly WordPart[];
      /** Null when there is no `:length`. */
      readonly length: readonly WordPart[] | null;
    });

export interface Word {
  readonly kind: "Word";
  readonly parts: readonly WordPart[];
}

export type RedirectionOp = ">" | ">>" | "<";

/**
 * `2>/dev/null` and `2>&1` are 145 of the 614 corpus lines — the single most
 * common piece of syntax after the pipe. Both are carried structurally so
 * the planner can turn them into flags instead of buffers.
 */
export type Redirection =
  | {
      readonly kind: "Redirection";
      readonly fd: number;
      readonly op: RedirectionOp;
      readonly target: Word;
      /** The target as typed, which Bash names in an ambiguous-redirect diagnostic. */
      readonly spelling: string;
    }
  | {
      readonly kind: "Redirection";
      readonly fd: number;
      readonly op: ">&";
      /** `2>&1` — duplicate this descriptor onto `fd`. */
      readonly targetFd: number;
    }
  | {
      readonly kind: "Redirection";
      readonly fd: number;
      /** A here-document; `<<-` tab stripping is already applied to the body. */
      readonly op: "<<";
      readonly body: Word;
    }
  | {
      readonly kind: "Redirection";
      readonly fd: number;
      /** A here-string: the word plus a trailing newline. */
      readonly op: "<<<";
      readonly target: Word;
    };

export interface SimpleCommand {
  readonly kind: "SimpleCommand";
  /** Never empty: a command with no words is a syntax error. */
  readonly words: readonly Word[];
  readonly redirections: readonly Redirection[];
  /** The one-based source line the command starts on. */
  readonly line: number;
}

/** Redirections after the closing word apply to the whole body. */
interface CompoundBase {
  readonly redirections: readonly Redirection[];
  /** The one-based source line of the opening word. */
  readonly line: number;
}

/** `( list )`: the body runs on a copy of the shell state. */
export interface Subshell extends CompoundBase {
  readonly kind: "Subshell";
  readonly body: readonly Statement[];
}

/** `{ list; }`: the body runs in the current shell. */
export interface Group extends CompoundBase {
  readonly kind: "Group";
  readonly body: readonly Statement[];
}

export interface IfClause {
  readonly condition: readonly Statement[];
  readonly body: readonly Statement[];
}

/** `if … then …` followed by any `elif` clauses, in order. */
export interface IfCommand extends CompoundBase {
  readonly kind: "If";
  readonly clauses: readonly IfClause[];
  readonly otherwise: readonly Statement[] | null;
}

/** `for NAME in WORDS; do …; done`. */
export interface ForCommand extends CompoundBase {
  readonly kind: "For";
  readonly name: string;
  readonly words: readonly Word[];
  readonly body: readonly Statement[];
}

/** `while LIST; do …; done`, or `until`, which runs the body while the condition fails. */
export interface LoopCommand extends CompoundBase {
  readonly kind: "While" | "Until";
  readonly condition: readonly Statement[];
  readonly body: readonly Statement[];
}

/** `NAME() BODY` or `function NAME BODY`; the body's redirections apply at every call. */
export interface FunctionDefinition extends CompoundBase {
  readonly kind: "Function";
  readonly name: string;
  readonly body: CompoundCommand;
}

/** What follows a `case` item: stop, run the next body, or test the next patterns. */
export type CaseTerminator = ";;" | ";&" | ";;&";

export interface CaseItem {
  readonly patterns: readonly Word[];
  readonly body: readonly Statement[];
  readonly terminator: CaseTerminator;
}

/** `case WORD in PATTERN) …;; esac`. */
export interface CaseCommand extends CompoundBase {
  readonly kind: "Case";
  readonly word: Word;
  readonly items: readonly CaseItem[];
}

export type CompoundCommand =
  | Subshell
  | Group
  | IfCommand
  | ForCommand
  | LoopCommand
  | CaseCommand
  | FunctionDefinition;

export type Command = SimpleCommand | CompoundCommand;

export interface Pipeline {
  readonly kind: "Pipeline";
  readonly commands: readonly Command[];
  /** `! pipeline` inverts the status. */
  readonly negated: boolean;
}

/** How a statement joins the one after it. `null` on the last. */
export type Connector = "&&" | "||" | ";";

export interface Statement {
  readonly kind: "Statement";
  readonly pipeline: Pipeline;
  readonly connector: Connector | null;
}

export interface Script {
  readonly kind: "Script";
  readonly statements: readonly Statement[];
}

/**
 * A construct we deliberately do not implement, or malformed input.
 *
 * `construct` names what was found so the caller can say "process
 * substitution is not supported here" rather than "syntax error at 17".
 */
export class ShellSyntaxError extends Error {
  readonly construct: string;
  readonly offset: number;

  constructor(construct: string, message: string, offset: number) {
    super(message);
    this.name = "ShellSyntaxError";
    this.construct = construct;
    this.offset = offset;
  }
}

/** Flatten a word to text. Only valid once globs are resolved or ignored. */
export function wordText(word: Word): string {
  let text = "";
  for (const part of word.parts) text += partText(part);
  return text;
}

/** A part as text; an expansion is shown in its source shape, not expanded. */
export function partText(part: WordPart): string {
  switch (part.kind) {
    case "Parameter":
      return `$${part.name}`;
    case "ParameterLength":
      return `\${#${part.name}}`;
    case "ParameterOperation":
      return `\${${part.name}${part.operator}${part.word.map(partText).join("")}${operationTail(part)}}`;
    case "Arithmetic":
      return `$((${part.parts.map(partText).join("")}))`;
    case "CommandSubstitution":
      return "$(…)";
    default:
      return part.value;
  }
}

function operationTail(part: ParameterOperation): string {
  if (part.operator === ":") {
    return part.length === null ? "" : `:${part.length.map(partText).join("")}`;
  }
  if (
    part.operator === "/" ||
    part.operator === "//" ||
    part.operator === "/#" ||
    part.operator === "/%"
  ) {
    return part.replacement === null ? "" : `/${part.replacement.map(partText).join("")}`;
  }
  return "";
}

/** The words inside a part that expand on their own, for walks over nested parts. */
export function innerWords(part: WordPart): ReadonlyArray<readonly WordPart[]> {
  if (part.kind === "Arithmetic") return [part.parts];
  if (part.kind !== "ParameterOperation") return [];
  if (part.operator === ":") return part.length === null ? [part.word] : [part.word, part.length];
  if (
    part.operator === "/" ||
    part.operator === "//" ||
    part.operator === "/#" ||
    part.operator === "/%"
  ) {
    return part.replacement === null ? [part.word] : [part.word, part.replacement];
  }
  return [part.word];
}

/** True when any part expands a parameter or runs a command. */
export function hasExpansion(word: Word): boolean {
  return word.parts.some(isExpansion);
}

export type ExpansionPart = Extract<
  WordPart,
  {
    readonly kind:
      | "Parameter"
      | "ParameterLength"
      | "ParameterOperation"
      | "Arithmetic"
      | "CommandSubstitution";
  }
>;

export function isExpansion(part: WordPart): part is ExpansionPart {
  return (
    part.kind === "Parameter" ||
    part.kind === "ParameterLength" ||
    part.kind === "ParameterOperation" ||
    part.kind === "Arithmetic" ||
    part.kind === "CommandSubstitution"
  );
}

/** True when any part can match more than one path. */
export function hasGlob(word: Word): boolean {
  return word.parts.some((part) => part.kind === "Glob");
}
