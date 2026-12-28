// What a list, pipeline, or compound command runs against.
//
// A runner is an async generator of output segments: each yielded stream is
// the stdout of one pipeline, drained or closed by the consumer before the
// runner resumes. The top level writes segments to the public sink; a
// compound stage flattens them into its own lazily produced stdout, so a
// downstream `head` that stops pulling stops the body as well.

import { NESTING_MAX } from "../../parse/nesting.js";
import type { Plan, PlannedCompound } from "../../plan/types.js";
import type { Captured, ExpansionFailure, LoopBudget } from "../arguments.js";
import { type ByteStream, encode } from "../bytes.js";
import {
  type BoundedFs,
  type Command,
  type CommandContext,
  type CommandResult,
  type NestedScript,
  ShellLimitError,
} from "../context.js";
import type { WaitLedger } from "../waits.js";
import type { FunctionCall } from "./call.js";
import type { ShellState, Variables } from "./state.js";

/** A shared stdin position that each pipeline borrows from in turn. */
export interface StdinCursor {
  borrow(): ByteStream | null;
}

/** A shell's own stderr: where a command's unredirected diagnostics go. */
export interface DiagnosticPort {
  writeBytes(bytes: Uint8Array): void;
  write(stream: ByteStream): Promise<void>;
  /** Bytes a command may still send here: the terminal sink's room, or unbounded for a pipe or file. */
  limit(): number;
  /** Everything written here is dropped, as under `{ …; } 2>/dev/null`. */
  readonly discards: boolean;
}

export interface ShellIO {
  readonly stdin: StdinCursor | null;
  readonly stderr: DiagnosticPort;
  /** The same bound for the unredirected stdout of a list's last stage. */
  stdoutLimit(): number;
}

/** Shared by every shell of one run. */
export interface Runtime {
  readonly fs: BoundedFs;
  readonly commands: ReadonlyMap<string, Command>;
  /** Names whose command is the consumer's, so nothing is known about what it does. */
  readonly replaced: ReadonlySet<string>;
  readonly loops: LoopBudget;
  readonly waits: WaitLedger;
  now(): number;
  /** Set once any settled command reports truncation. */
  truncated: boolean;
  /** Runs a compound command's body; injected so the pipeline need not import the interpreter. */
  compound(stage: PlannedCompound, frame: Frame): Segments;
  /** Runs a command substitution; injected for the same reason. */
  substitute(body: Plan, frame: Frame, io: SubstitutionIO): Promise<Substituted>;
  /** Runs a function call's body; injected for the same reason. */
  call(call: FunctionCall, frame: Frame): Segments;
  /** Runs the text of `bash -c`; injected for the same reason. */
  script(
    script: NestedScript,
    context: CommandContext,
    limits: OutputLimits,
    depth: number,
  ): CommandResult;
  /** In a nested shell, fires when whoever invoked it stopped waiting for it. */
  readonly signal?: AbortSignal;
  /** Before each pipeline: throws once `signal` fired, and lets its timer fire. */
  checkStop(): Promise<void>;
}

/** The live terminal bounds of a routed body's stdout and stderr destinations. */
export interface OutputLimits {
  stdout(): number;
  stderr(): number;
}

/** Where a command substitution reads and reports, bound by the command that expands it. */
export interface SubstitutionIO {
  readonly stdin: StdinCursor | null;
  readonly stderr: DiagnosticPort;
  /** The expanding command's line, which Bash names in diagnostics from inside. */
  readonly line: number;
  /** Prefix assignments made so far, exported into the substitution's shell. */
  readonly exports?: ReadonlyMap<string, string>;
}

export interface Substituted extends Captured {
  readonly status: number;
}

export interface Frame {
  readonly shell: ShellState;
  readonly io: ShellIO;
  /** Enclosing loops that `break` and `continue` may leave in this shell. */
  readonly loops: number;
  /**
   * Compound commands, substitutions, function calls, and invoked commands
   * the executor is inside of, across shells: what the JavaScript stack holds.
   */
  readonly depth: number;
  /**
   * In an `if` condition, a non-final `&&`/`||` operand, or under `!`, and
   * in everything such a command contains: `set -e` does not exit there.
   */
  readonly errexitIgnored: boolean;
  /**
   * Inside a command substitution, the line of the command that expanded it:
   * Bash names that line in every diagnostic from inside.
   */
  readonly substitutionLine?: number;
  /** The innermost function call this frame runs in, if any. */
  readonly call?: CallScope;
}

/** A function call in progress: what its `local` declarations put back on return. */
export interface CallScope {
  /** The call's own variables; a `local` in a copy of the shell dies with the copy. */
  readonly variables: Variables;
  /** Names already local here, which a repeated `local NAME` leaves as they are. */
  readonly localized: Set<string>;
  readonly restores: Array<() => void>;
}

/** The call scope for a copy of the shell: what the copy declares stays in the copy. */
export function copiedCall(frame: Frame): { readonly call?: CallScope } {
  const call = frame.call;
  return call === undefined ? {} : { call: { ...call, localized: new Set(call.localized) } };
}

/** A request to leave enclosing constructs, carried up to the one that consumes it. */
export type Flow =
  | { readonly kind: "exit" }
  | { readonly kind: "return" }
  | { readonly kind: "break" | "continue"; readonly levels: number };

export const EXIT: Flow = { kind: "exit" };
export const RETURN: Flow = { kind: "return" };

export interface Outcome {
  readonly status: number;
  readonly flow: Flow | null;
}

export type Segments<Result extends Outcome = Outcome> = AsyncGenerator<
  ByteStream,
  Result,
  undefined
>;

export interface PipelineOutcome extends Outcome {
  /** The pipeline is one compound command whose body ran, not one whose redirection failed. */
  readonly compoundRan: boolean;
}

/**
 * The frame one level deeper. Past the parser's static cap only recursion can
 * get here, and it fails the run rather than overflowing the stack (ADR-0027).
 */
export function deeper<Inner extends Frame>(frame: Inner): Inner {
  return { ...frame, depth: nextDepth(frame.depth) };
}

/** One level below `depth`, for a level that is not a frame: a command another runs. */
export function nextDepth(depth: number): number {
  if (depth >= NESTING_MAX) {
    throw new ShellLimitError("nesting", `exceeded the ${NESTING_MAX}-level nesting limit`);
  }
  return depth + 1;
}

/**
 * Bash exits a shell that fails fatally, such as on `set -u`, with this
 * status; an arithmetic failure carries its own.
 */
export function fatalStatus(frame: Frame, error: ExpansionFailure): number {
  if (error.status !== null) return error.status;
  return frame.shell.options.errexit || frame.shell.forked ? 1 : 127;
}

/** Word expansion fails before redirections apply, so the shell's own stderr hears it. */
export function reportUnbound(frame: Frame, line: number, error: ExpansionFailure): void {
  frame.io.stderr.writeBytes(encode(`${located(frame, line)}: ${error.message}\n`));
}

/**
 * The prefix of a Bash diagnostic. Bash names a function body defined by
 * `bash -c` as `environment`, at the body's own line, even through `$( … )`.
 */
export function located(frame: Frame, line: number): string {
  return `${shellName(frame)}: line ${reportedLine(frame, line)}`;
}

export function shellName(frame: Frame): string {
  return frame.call === undefined ? frame.shell.name : "environment";
}

/** The line a diagnostic names: the command's own, or the expanding command's. */
export function reportedLine(frame: Frame, line: number): number {
  return frame.substitutionLine ?? line;
}
