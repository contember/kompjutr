// What a command is handed.
//
// Bounds are a property of the executor, not of the agent's discipline: an
// agent that forgets `| head` must still get a bounded result. Every command
// reaches the filesystem through `BoundedFs`, which counts the calls, so a
// pathological pattern cannot walk a million rows however the command is
// written.

import type { ByteStream } from "./bytes.js";
import type { ShellOptions } from "./compound/state.js";
import type { BoundedFs } from "./files/bounded.js";
import type { WorkingDirectory } from "./files/directory.js";
import type { WaitLedger } from "./waits.js";

export { BoundedFs, DEV_NULL } from "./files/bounded.js";
export {
  CommandStoppedError,
  DEFAULT_LIMITS,
  type Limits,
  RetainedBudget,
  type ShellLimit,
  ShellLimitError,
} from "./files/budget.js";

export interface CommandContext {
  readonly fs: BoundedFs;
  /** Fires when whoever invoked this command stopped waiting for it. */
  readonly signal?: AbortSignal;
  /** `$PWD`: the working directory as it was entered, links included. For messages only. */
  readonly cwd: string;
  /** The working directory itself. `resolve(context, operand)` starts from it. */
  readonly directory: WorkingDirectory;
  /** Arguments after the command name, globs already expanded. */
  readonly argv: readonly string[];
  /** The previous stage, or null when this command is first. */
  readonly stdin: ByteStream | null;
  /**
   * The exported variables, frozen: the caller's snapshot as the script has
   * exported, changed, or unset it, plus this command's prefix assignments.
   */
  readonly env?: Readonly<Record<string, string>>;
  /** Status of the most recently selected pipeline in the current list. */
  readonly currentStatus: number;
  /** True only for a direct command that may terminate this run. */
  readonly mayExitRun: boolean;
  /** The command's one-based source line, which Bash's builtins name in diagnostics. */
  readonly line: number;
  /** `bash: line N`, or `environment: line N` inside a function: Bash's diagnostic prefix. */
  readonly location: string;
  /** Milliseconds since the epoch, from `ShellOptions.now`. The shell's only clock. */
  now(): number;
  /** What the run may still spend in `sleep`, shared by every command of the run. */
  readonly waits: WaitLedger;
  /** Whether the shell defines a function of this name now; `type` and `command -v` ask. */
  definesFunction(name: string): boolean;
  /** From a lifted `head -N`. Sizes the first discovery page. */
  readonly limitHint: number | null;
  /** Planned stream destinations and the bytes still available to this stage. */
  readonly output: CommandOutput;
  /** Write exact diagnostic bytes without a command prefix or newline. */
  diagnostic(bytes: Uint8Array): void;
  /** Write a diagnostic. Already honours `2>/dev/null` and `2>&1`. */
  warn(message: string): void;
  /** Change the session's working directory, recording `OLDPWD`. Only `cd` uses it. */
  chdir(directory: WorkingDirectory): void;
  /** `$OLDPWD`, for `cd -`. */
  readonly oldpwd: string | undefined;
  /** Stdout's `>> file` and stdin's `< file` inode, so `cat` can refuse to append a file to itself. */
  readonly redirected: { readonly appendPath: string | null; readonly stdinIno: number | null };
  /**
   * Run another registered command. `xargs`, `find -exec`, and `env` use it; it exists as
   * a named seam rather than a registry handed to every command so that the
   * set of commands able to invoke others stays one grep away.
   *
   * The sub-invocation shares this context's `fs`, so its filesystem calls
   * count against the same ceiling — a `xargs` over ten thousand paths
   * cannot escape the budget by spreading the work across invocations.
   *
   * Returns null when no such command is registered.
   */
  invoke(
    name: string,
    argv: readonly string[],
    options?: InvokeOptions,
  ): Promise<CommandResult | null>;
  /**
   * Run a script in a new shell that starts from this command's directory, `env`, and
   * stdin, within the run's budgets. Only `bash` and `sh` use it.
   */
  runScript(script: NestedScript): CommandResult;
}

export interface NestedScript {
  /** The command that runs it, which the iteration limit names. */
  readonly command: string;
  /** `$0`, which diagnostics name. */
  readonly name: string;
  readonly source: string;
  /** `$1`… */
  readonly args: readonly string[];
  readonly options: Readonly<ShellOptions>;
}

export interface InvokeOptions {
  /** Replaces the environment the sub-invocation sees, as `env NAME=value cmd` does. */
  readonly env?: Readonly<Record<string, string>>;
  /** What the sub-invocation reads; none by default, as `xargs` gives its commands. */
  readonly stdin?: ByteStream | null;
  /** `stdin` is a borrow of the caller's own, so it reads the same file. */
  readonly borrowsStdin?: boolean;
  /** Stops the sub-invocation: its filesystem calls fail and a `sleep` ends. */
  readonly signal?: AbortSignal;
}

export interface CommandOutput {
  readonly maxStdoutBytes: number;
  readonly maxStderrBytes: number;
  readonly maxCombinedOutputBytes: number;
  readonly discardStderr: boolean;
}

export interface CommandResult {
  readonly stdout: ByteStream;
  /** Valid once stdout is drained or closed. */
  status(): number;
  /** Valid once stdout is drained or closed. */
  truncated?(): boolean;
  /** Shell-level control requested after this command has settled. */
  readonly control?: { readonly kind: "exit"; readonly terminateRun: boolean };
}

export type Command = (context: CommandContext) => CommandResult | Promise<CommandResult>;

/** A command that produces its whole output at once. */
export function result(stdout: ByteStream, status = 0): CommandResult {
  return { stdout, status: () => status, truncated: () => false };
}

/**
 * A command whose exit status is only known after its stream is consumed —
 * `grep` returns 1 when nothing matched, and that is not known up front.
 */
export function deferred(build: (setStatus: (code: number) => void) => ByteStream): CommandResult {
  let status = 0;
  const stdout = build((code) => {
    status = code;
  });
  return { stdout, status: () => status, truncated: () => false };
}

/** A failed command: a diagnostic on stderr and a non-zero status. */
export function fail(context: CommandContext, message: string, status = 1): CommandResult {
  context.warn(message);
  return { stdout: (function* () {})(), status: () => status, truncated: () => false };
}
