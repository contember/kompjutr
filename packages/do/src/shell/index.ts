// The public surface: `@kompjutr/do/shell`.
//
// A bash-shaped command surface over `Filesystem`, in which a command is a
// query rather than a tree walk. See docs/archive/plans/shell.md for what it does
// and, more usefully, for what it deliberately does not.

import type { Filesystem } from "../fs/types.js";
import { builtinCommands } from "./commands/index.js";
import { afterwards, decode } from "./exec/bytes.js";
import { type Command, DEFAULT_LIMITS, type Limits } from "./exec/context.js";
import { type ExecResult, execute } from "./exec/execute.js";
import { ShellSyntaxError } from "./parse/ast.js";
import { parse } from "./parse/parser.js";
import { planScript } from "./plan/plan.js";
import { initializeShellSchema } from "./schema.js";
import { DEFAULT_CWD, ShellSession } from "./session.js";

export interface ShellOptions {
  readonly fs: Filesystem;
  /** Identifies the persistent working directory. One row per session. */
  readonly sessionId?: string;
  /** Where a brand-new session starts. */
  readonly cwd?: string;
  /**
   * Commands layered on top of the built-ins. This is where a consumer
   * injects `git`; the shell never imports the git layer itself.
   */
  readonly commands?: ReadonlyMap<string, Command>;
  readonly limits?: Limits;
  /** Milliseconds since the epoch, for `date` and friends. Defaults to `Date.now`. */
  readonly now?: () => number;
}

export interface ShellRunOptions {
  readonly stdin?: Uint8Array | string;
  readonly env?: Readonly<Record<string, string>>;
}

export interface RunResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly cwd: string;
  /** True when the stdout or stderr ceiling stopped the result early. */
  readonly truncated: boolean;
  /** Filesystem operations the run cost. The metric that matters. */
  readonly operations: number;
  /** Peak shell-owned intermediate bytes, excluding public stdout and stderr. */
  readonly peakRetainedBytes: number;
}

export interface Shell {
  /** Run one command line. Text in, text out. */
  run(source: string, options?: ShellRunOptions): Promise<RunResult>;
  /** Run one command line, keeping stdout as bytes. */
  exec(source: string, options?: ShellRunOptions): Promise<ExecResult>;
  cwd(): string;
}

export function createShell(options: ShellOptions): Shell {
  const sessionId = options.sessionId ?? "default";
  initializeShellSchema(options.fs.db);
  const session = new ShellSession(options.fs.db, sessionId, options.cwd ?? DEFAULT_CWD);

  const commands = builtinCommands();
  const replaced = new Set(options.commands?.keys());
  if (options.commands !== undefined) {
    for (const [name, command] of options.commands) commands.set(name, injected(command));
  }

  const exec = async (source: string, runOptions?: ShellRunOptions): Promise<ExecResult> => {
    const before = session.cwd();
    let plan: ReturnType<typeof planScript>;
    try {
      plan = planScript(parse(source));
    } catch (error) {
      if (error instanceof ShellSyntaxError) {
        const message = new TextEncoder().encode(`kompjutr: ${error.message}\n`);
        const maxOutputBytes = options.limits?.maxOutputBytes ?? DEFAULT_LIMITS.maxOutputBytes;
        const stderr = message.subarray(0, Math.max(0, maxOutputBytes));
        return {
          stdout: new Uint8Array(0),
          stderr,
          exitCode: 2,
          cwd: before,
          truncated: stderr.length < message.length,
          operations: 0,
          peakRetainedBytes: 0,
        };
      }
      throw error;
    }

    const outcome = await execute(plan, {
      fs: options.fs,
      directory: session.directory(),
      commands,
      replaced,
      limits: options.limits ?? DEFAULT_LIMITS,
      stdin: runOptions?.stdin,
      env: runOptions?.env,
      now: options.now,
    });
    session.leave(outcome.directory.logical, outcome.identity, () => outcome.hasStrayed());
    return outcome.result;
  };

  return {
    exec,
    run: async (source: string, runOptions?: ShellRunOptions): Promise<RunResult> => {
      const outcome = await exec(source, runOptions);
      return {
        stdout: decode(outcome.stdout),
        stderr: decode(outcome.stderr),
        exitCode: outcome.exitCode,
        cwd: outcome.cwd,
        truncated: outcome.truncated,
        operations: outcome.operations,
        peakRetainedBytes: outcome.peakRetainedBytes,
      };
    },
    cwd: () => session.cwd(),
  };
}

/** A consumer's command changes files past the shell, so its directory is looked up again. */
function injected(command: Command): Command {
  return async (context) => {
    const { fs } = context;
    fs.settleUnknown();
    try {
      const outcome = await command(context);
      return {
        stdout: afterwards(outcome.stdout, () => fs.displaced()),
        status: () => outcome.status(),
        truncated: () => outcome.truncated?.() ?? false,
        ...(outcome.control === undefined ? {} : { control: outcome.control }),
      };
    } finally {
      fs.displaced();
    }
  };
}

export type { ByteStream } from "./exec/bytes.js";
export type { CommandContext, CommandResult } from "./exec/context.js";
export type { Command, ExecResult, Limits };
export { DEFAULT_LIMITS, ShellSyntaxError };
