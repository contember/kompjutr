import { type ByteStream, line } from "./bytes.js";
import { type Frame, nextDepth, type OutputLimits, type Runtime } from "./compound/frame.js";
import type { CommandContext, CommandResult, InvokeOptions } from "./context.js";
import type { HeldChunk, OutputDestination, ResolvedRedirections } from "./routing-types.js";
import { diagnosticsFor } from "./stage-output.js";

/** What a diagnostic names: a command, or a compound command's opening word. */
export interface StageLabel {
  readonly name: string;
  readonly line: number;
  /** Bash's diagnostic prefix for this line: `bash: line N` or `environment: line N`. */
  readonly location: string;
}

/**
 * Every pipeline stage is a shell of its own, so a direct `exit` may end it:
 * the run, a subshell, or just that stage of a multi-stage pipeline.
 */
export function commandContext(
  label: StageLabel,
  redirections: ResolvedRedirections,
  lastStage: boolean,
  argv: readonly string[],
  stdin: ByteStream | null,
  limitHint: number | null,
  frame: Frame,
  runtime: Runtime,
  routedDiagnostics: Map<OutputDestination, HeldChunk[]>,
  env: Readonly<Record<string, string>> | undefined,
): CommandContext {
  const output = commandOutput(redirections, lastStage, frame);
  const diagnostic = (bytes: Uint8Array): void => {
    if (bytes.length === 0 || redirections.stderr.kind === "drop") return;
    if (redirections.stderr.kind === "diagnostic") {
      frame.io.stderr.writeBytes(bytes);
    } else {
      diagnosticsFor(routedDiagnostics, redirections.stderr).push({
        bytes,
        release: runtime.fs.retained.retain(bytes.length, "routed diagnostic"),
      });
    }
  };
  const shell = frame.shell;
  const warnAs =
    (name: string) =>
    (message: string): void => {
      if (redirections.stderr.kind === "drop") return;
      diagnostic(line(`${name}: ${message}`));
    };
  const limits: OutputLimits = {
    stdout: () => destinationLimit(redirections.stdout, lastStage, frame),
    stderr: () => destinationLimit(redirections.stderr, lastStage, frame),
  };
  const context: CommandContext = {
    fs: runtime.fs,
    ...(runtime.signal === undefined ? {} : { signal: runtime.signal }),
    cwd: shell.directory.logical,
    directory: shell.directory,
    argv,
    stdin,
    env,
    currentStatus: shell.status,
    now: runtime.now,
    waits: runtime.waits,
    definesFunction: (name) => shell.functions.has(name),
    mayExitRun: true,
    line: label.line,
    location: label.location,
    limitHint,
    output,
    diagnostic,
    warn: warnAs(label.name),
    chdir: (directory) => {
      // Bash exports OLDPWD once `cd` sets it.
      shell.variables.export("OLDPWD", shell.directory.logical);
      shell.directory = directory;
    },
    oldpwd: shell.variables.get("OLDPWD"),
    redirected: {
      appendPath:
        redirections.stdout.kind === "file" && redirections.stdout.append
          ? redirections.stdout.path
          : null,
      stdinIno:
        redirections.stdin?.kind === "input" ? (redirections.stdin.target?.ino ?? null) : null,
    },
    invoke: (name, subArgv, options) => invokeFrom(context, frame.depth, name, subArgv, options),
    runScript: (script) => runtime.script(script, context, limits, frame.depth),
  };
  // A sub-invocation derives from the context that invokes it, so a nested
  // one (`timeout 1 find -exec …`, `env A=1 xargs …`) keeps its stop signal and env.
  // Each nesting is a stack level, so it counts toward the run's depth cap.
  const invokeFrom = async (
    caller: CommandContext,
    callerDepth: number,
    name: string,
    subArgv: readonly string[],
    options?: InvokeOptions,
  ): Promise<CommandResult | null> => {
    const command = runtime.commands.get(name);
    if (command === undefined) return null;
    const depth = nextDepth(callerDepth);
    const signal = options?.signal;
    const parent = caller.signal;
    // No demand hint: the caller consumes the output on its own terms. The
    // diagnostics carry the invoked name, as a child process's would.
    const child: CommandContext = {
      ...caller,
      ...(signal === undefined
        ? {}
        : {
            fs: caller.fs.until(signal),
            signal: parent === undefined ? signal : AbortSignal.any([parent, signal]),
          }),
      argv: subArgv,
      env: options?.env ?? caller.env,
      stdin: options?.stdin ?? null,
      // `env` and `timeout` pass the caller's stdin through, `find` lends it; anything else
      // is a new stream.
      redirected: {
        appendPath: caller.redirected.appendPath,
        stdinIno:
          options?.stdin === caller.stdin || options?.borrowsStdin === true
            ? caller.redirected.stdinIno
            : null,
      },
      limitHint: null,
      mayExitRun: false,
      // A stopped command, like a killed process, says nothing more.
      warn: (message) => {
        if (child.signal?.aborted !== true) warnAs(name)(message);
      },
      diagnostic: (bytes) => {
        if (child.signal?.aborted !== true) caller.diagnostic(bytes);
      },
      invoke: (next, nextArgv, nextOptions) =>
        invokeFrom(child, depth, next, nextArgv, nextOptions),
      runScript: (script) => runtime.script(script, child, limits, depth),
    };
    return command(child);
  };
  return context;
}

function commandOutput(
  redirections: ResolvedRedirections,
  lastStage: boolean,
  frame: Frame,
): CommandContext["output"] {
  const maxStdoutBytes = destinationLimit(redirections.stdout, lastStage, frame);
  const maxStderrBytes = destinationLimit(redirections.stderr, lastStage, frame);
  const discardStderr =
    redirections.stderr.kind === "drop" ||
    (redirections.stderr.kind === "diagnostic" && frame.io.stderr.discards);
  const maxCombinedOutputBytes =
    redirections.stdout === redirections.stderr
      ? Math.max(maxStdoutBytes, maxStderrBytes)
      : safeSum(maxStdoutBytes, maxStderrBytes);
  return {
    maxStdoutBytes,
    maxStderrBytes,
    maxCombinedOutputBytes,
    discardStderr,
  };
}

// Only a terminal sink truncates. Pipe and redirect bytes are semantic input,
// so the retained budget fails the run instead of shortening them.
export function destinationLimit(
  destination: OutputDestination,
  lastStage: boolean,
  frame: Frame,
): number {
  if (destination.kind === "drop") return 0;
  if (destination.kind === "diagnostic") return frame.io.stderr.limit();
  if (destination.kind === "output" && lastStage) return frame.io.stdoutLimit();
  return Number.MAX_SAFE_INTEGER;
}

function safeSum(left: number, right: number): number {
  return Math.min(Number.MAX_SAFE_INTEGER, left + right);
}
