// One pipeline stage, in two steps: `prepareStage` resolves the command and
// expands its words and redirections; `startStage` invokes it — a registry
// command, an executor builtin, or a compound body — and wraps its output for
// routing.

import type { PlannedCompound, PlannedStage } from "../plan/types.js";
import { type ExpandedArguments, ExpansionFailure } from "./arguments.js";
import { type ByteStream, close, isAsyncByteStream, line, withLiveReader } from "./bytes.js";
import { commandContext, destinationLimit, type StageLabel } from "./command-context.js";
import {
  type Flow,
  type Frame,
  fatalStatus,
  located,
  type Runtime,
  reportedLine,
  reportUnbound,
  type StdinCursor,
} from "./compound/frame.js";
import { NESTED_SHELLS } from "./compound/options.js";
import { runRoutedCompound } from "./compound/routed.js";
import type { ShellState } from "./compound/state.js";
import { StreamCursor } from "./compound/stdin.js";
import { type BoundedFs, type CommandResult, CommandStoppedError } from "./context.js";
import { ShellExpansion } from "./expansion/shell-expansion.js";
import { climbsBehindName, resolveName } from "./files/directory.js";
import {
  AmbiguousRedirect,
  isFilesystemError,
  openRedirectionFiles,
  reportRedirectionFailure,
  resolveRedirections,
  TargetExpansionFailure,
} from "./redirections.js";
import type { HeldChunk, OutputDestination, ResolvedRedirections } from "./routing-types.js";
import {
  type CommandTarget,
  commandTarget,
  expandCommandWords,
  opensInChild,
  type Runner,
} from "./simple.js";
import { diagnosticsFor, rethrowAfterCommandCleanup, stageOutput } from "./stage-output.js";
import { readText, readWholeFile } from "./stdin-text.js";

type StageTarget =
  | {
      readonly kind: "command";
      readonly runner: Runner;
      readonly env: Readonly<Record<string, string>> | undefined;
    }
  | { readonly kind: "compound"; readonly stage: PlannedCompound }
  /** A function call runs like a compound stage, with the stage's words as `$1`…. */
  | { readonly kind: "call"; readonly name: string; readonly body: PlannedCompound };

export interface StageSettlement {
  status(): number;
  truncated(): boolean;
  flow(): Flow | null;
  /** False for a compound whose body was closed before it finished. */
  ran(): boolean;
}

export interface PreparedStage {
  readonly label: StageLabel;
  readonly target: StageTarget;
  readonly expanded: ExpandedArguments;
  readonly redirections: ResolvedRedirections;
}

export type Preparation =
  | { readonly kind: "ready"; readonly stage: PreparedStage }
  /** The stage's shell ended before its command ran; `exit` when it ends the shell. */
  | { readonly kind: "failed"; readonly status: number; readonly exit: boolean }
  /** A redirection failed: the command does not run, the stage's status is 1. */
  | { readonly kind: "refused"; readonly output: Uint8Array | null };

export interface StartedStage {
  readonly output: ByteStream;
  readonly routed: Map<OutputDestination, HeldChunk[]>;
  readonly settlement: StageSettlement;
}

const OPENING_WORDS = {
  subshell: "(",
  group: "{",
  if: "if",
  for: "for",
  while: "while",
  until: "until",
  case: "case",
  define: "function",
} as const;

const NO_ARGUMENTS: ExpandedArguments = { argv: [], release: () => {} };

/**
 * Expands the stage's words, binds its redirections, and expands its
 * assignments, in that order; without a command the assignments come before the
 * redirections. `stdin` is what a command substitution in the
 * stage reads: the shell's input for a first stage, else the pipe.
 */
export async function prepareStage(
  planned: PlannedStage,
  frame: Frame,
  runtime: Runtime,
  stdin: StdinCursor | null,
): Promise<Preparation> {
  const lineNumber = reportedLine(frame, planned.line);
  const expansion = new ShellExpansion(
    frame,
    runtime,
    { stdin, stderr: frame.io.stderr, line: lineNumber },
    { last: null },
  );
  const failed = (error: ExpansionFailure, exit: boolean): Preparation => {
    // An unexpandable word ends the stage's shell; Bash reports it on the shell's stderr.
    reportUnbound(frame, planned.line, error);
    return { kind: "failed", status: fatalStatus(frame, error), exit };
  };

  let name: string | null = null;
  let expanded = NO_ARGUMENTS;
  if (planned.kind === "command") {
    try {
      const words = await expandCommandWords(planned, expansion);
      name = words.name;
      expanded = words;
    } catch (error) {
      if (!(error instanceof ExpansionFailure)) throw error;
      return failed(error, true);
    }
  }
  const label: StageLabel = {
    name: planned.kind === "command" ? (name ?? "") : OPENING_WORDS[planned.kind],
    line: lineNumber,
    location: located(frame, planned.line),
  };

  let assigned: CommandTarget | null = null;
  let child: ShellState | null = null;
  if (planned.kind === "command" && name === null) {
    // With no command left, Bash makes the assignments before it touches any target.
    try {
      assigned = await commandTarget(planned, name, expansion, frame, runtime);
      if (opensInChild(planned)) child = frame.shell.clone(true);
    } catch (error) {
      expanded.release();
      if (!(error instanceof ExpansionFailure)) throw error;
      return failed(error, true);
    }
  }

  let redirections: ResolvedRedirections;
  try {
    redirections = await resolveRedirections(
      planned,
      child === null ? expansion : expansion.within(child),
    );
    // A compound body, a function or a nested shell may read anything; a simple command reads
    // what its words name. A `cp`, also of `find` or `xargs`, may write the output under another name.
    const harmless =
      name === null || (!runtime.replaced.has(name) && onlyPrints(name, expanded.argv));
    const mayRead = (path: string): boolean =>
      planned.kind !== "command" ||
      (name !== null && frame.shell.functions.has(name)) ||
      (!harmless &&
        ([name ?? "", ...expanded.argv].some(
          (word) => NESTED_SHELLS.has(word) || /\bcp\b/.test(word),
        ) ||
          expanded.argv.some(
            (word) => climbsBehindName(word) || resolveName(expansion, word) === path,
          )));
    await openRedirectionFiles(redirections, runtime.fs, mayRead, harmless);
  } catch (error) {
    expanded.release();
    if (error instanceof TargetExpansionFailure) {
      return failed(error.failure, error.fatal && child === null);
    }
    if (error instanceof AmbiguousRedirect) {
      if (!error.dropped) frame.io.stderr.writeBytes(line(`${label.location}: ${error.message}`));
      return { kind: "refused", output: null };
    }
    if (isFilesystemError(error)) {
      const output = await reportRedirectionFailure(error, label, runtime.fs, frame.io.stderr);
      return { kind: "refused", output };
    }
    throw error;
  } finally {
    child?.release();
  }

  if (planned.kind !== "command") {
    return {
      kind: "ready",
      stage: { label, target: { kind: "compound", stage: planned }, expanded, redirections },
    };
  }
  const body = name === null ? undefined : frame.shell.functions.get(name);
  if (body !== undefined && name !== null && planned.assignments.length === 0) {
    return {
      kind: "ready",
      stage: { label, target: { kind: "call", name, body }, expanded, redirections },
    };
  }
  try {
    const target = assigned ?? (await commandTarget(planned, name, expansion, frame, runtime));
    const words = expanded;
    const owned: ExpandedArguments = {
      argv: words.argv,
      release: () => {
        try {
          target.release();
        } finally {
          words.release();
        }
      },
    };
    return {
      kind: "ready",
      stage: {
        label,
        target: {
          kind: "command",
          runner: target.runner,
          env: target.env,
        },
        expanded: owned,
        redirections,
      },
    };
  } catch (error) {
    expanded.release();
    if (!(error instanceof ExpansionFailure)) throw error;
    return failed(error, true);
  }
}

/**
 * Whether running the command shows in nothing but its output, not even a diagnostic:
 * `echo` without escapes, `printf` with plain `%s`. Loops write most files with these.
 */
function onlyPrints(name: string, argv: readonly string[]): boolean {
  const [first = ""] = argv;
  if (name === "echo") return !first.startsWith("-");
  return name === "printf" && /^(?!-)(?:[^%\\]|%[%s]|\\[nt])+$/.test(first);
}

/** `< file` or here-text replaces the previous stage's output, which is closed first. */
export async function replaceInput(
  prior: ByteStream | null,
  stage: PreparedStage,
  fs: BoundedFs,
): Promise<ByteStream | null> {
  const stdin = stage.redirections.stdin;
  if (stdin === null) return prior;
  let priorClosed = false;
  const closePrior = async (): Promise<void> => {
    if (priorClosed) return;
    priorClosed = true;
    await close(prior);
  };
  try {
    await closePrior();
    if (stdin.kind === "text") return readText(fs, stdin.text);
    const opened = stdin.target;
    // A command reads the file as opened; a body of several may change it between reads.
    const live = (): ByteStream => readWholeFile(fs, stdin.path, undefined, true);
    return stage.target.kind === "command"
      ? withLiveReader(
          readWholeFile(fs, stdin.path, () => opened),
          live,
        )
      : live();
  } catch (error) {
    try {
      await closePrior();
    } finally {
      stage.expanded.release();
    }
    throw error;
  }
}

export async function startStage(
  stage: PreparedStage,
  input: ByteStream | null,
  position: { readonly first: boolean; readonly last: boolean },
  limitHint: number | null,
  frame: Frame,
  runtime: Runtime,
): Promise<StartedStage> {
  const { label, target, expanded, redirections } = stage;
  const routed = new Map<OutputDestination, HeldChunk[]>();
  let produced: CommandResult;
  let flow: () => Flow | null;
  let ran: () => boolean = () => true;
  let release: () => void | Promise<void>;
  let asyncRelease: boolean;

  if (target.kind === "command") {
    const context = commandContext(
      label,
      redirections,
      position.last,
      expanded.argv,
      input,
      limitHint,
      frame,
      runtime,
      routed,
      target.env,
    );
    let outcome: Awaited<ReturnType<Runner>>;
    try {
      // The stop may have come while the words expanded: `y=$(sleep 9) read z`.
      if (runtime.signal?.aborted === true) throw new CommandStoppedError();
      outcome = await target.runner(context, frame);
    } catch (error) {
      rethrowAfterCommandCleanup(error, expanded, routed);
    }
    produced = outcome.result;
    const stageFlow = outcome.flow;
    flow = () => stageFlow;
    release = releaseCommandStage(input, expanded);
    asyncRelease = input !== null && isAsyncByteStream(input);
  } else {
    const context = commandContext(
      label,
      redirections,
      position.last,
      [],
      null,
      null,
      frame,
      runtime,
      routed,
      frame.shell.variables.exported(),
    );
    let cursor: StdinCursor | null = null;
    let owned: StreamCursor | null = null;
    if (position.first && redirections.stdin === null) {
      // The body borrows the shell's own stdin, one pipeline at a time.
      await close(input);
      cursor = frame.io.stdin;
    } else if (input !== null) {
      owned = new StreamCursor(input, runtime.fs.retained, redirections.stdin?.kind === "input");
      cursor = owned;
    }
    const limits = {
      stdout: () => destinationLimit(redirections.stdout, position.last, frame),
      stderr: () => destinationLimit(redirections.stderr, position.last, frame),
    };
    const body =
      target.kind === "call"
        ? (inner: Frame) =>
            runtime.call({ name: target.name, body: target.body, argv: expanded.argv }, inner)
        : (inner: Frame) => runtime.compound(target.stage, inner);
    const run = runRoutedCompound(body, context, limits, frame, cursor);
    produced = run.result;
    flow = () => run.outcome()?.flow ?? null;
    ran = () => run.outcome() !== null;
    release = async () => {
      try {
        await owned?.close();
      } finally {
        if (target.kind === "call") expanded.release();
      }
    };
    asyncRelease = true;
  }

  const output = stageOutput(
    produced.stdout,
    diagnosticsFor(routed, redirections.stdout),
    release,
    asyncRelease,
  );
  return {
    output,
    routed,
    settlement: {
      status: () => produced.status(),
      truncated: () => produced.truncated?.() ?? false,
      flow,
      ran,
    },
  };
}

function releaseCommandStage(
  input: ByteStream | null,
  expanded: ExpandedArguments,
): () => void | Promise<void> {
  if (input !== null && isAsyncByteStream(input)) {
    return async (): Promise<void> => {
      try {
        await close(input);
      } finally {
        expanded.release();
      }
    };
  }
  return (): void => {
    try {
      input?.return?.();
    } finally {
      expanded.release();
    }
  };
}
