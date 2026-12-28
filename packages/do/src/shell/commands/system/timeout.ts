// `timeout` in uutils' shape. The command runs through the invoke seam with
// this stage's stdin. The limit is wall-clock time, raced against the
// command's start and against each output chunk, so a command that waits
// (`sleep`) is cut off. A command busy without yielding finishes that step
// first; the operation budget bounds the step.

import { close, empty, encode, owned } from "../../exec/bytes.js";
import {
  type Command,
  type CommandContext,
  type CommandResult,
  result,
} from "../../exec/context.js";
import { type CommandSpec, type Occurrence, parseCommandLine, parseFailure } from "./clap.js";
import { SHELL_ONLY } from "./env.js";
import { intervalSeconds } from "./sleep.js";

const TIMED_OUT = 124;
const FAILED = 125;
const NOT_FOUND = 127;
const USAGE = "timeout [OPTION] DURATION COMMAND...";
const TRY = "Try 'timeout --help' for more information.\n";
const HEXADECIMAL = /^\s*\+?0[xX]([0-9a-fA-F]+)$/;

// The signals uutils names, by number; `EXIT` is 0.
const SIGNALS = [
  "EXIT",
  "HUP",
  "INT",
  "QUIT",
  "ILL",
  "TRAP",
  "ABRT",
  "BUS",
  "FPE",
  "KILL",
  "USR1",
  "SEGV",
  "USR2",
  "PIPE",
  "ALRM",
  "TERM",
  "STKFLT",
  "CHLD",
  "CONT",
  "STOP",
  "TSTP",
  "TTIN",
  "TTOU",
  "URG",
  "XCPU",
  "XFSZ",
  "VTALRM",
  "PROF",
  "WINCH",
  "POLL",
  "PWR",
  "SYS",
];
const TERM = 15;

const SPEC: CommandSpec = {
  usage: USAGE,
  stopAtFirstOperand: true,
  options: [
    { name: "signal", short: ["s"], value: "required", valueName: "SIGNAL" },
    { name: "kill-after", short: ["k"], value: "required", valueName: "DURATION" },
    { name: "preserve-status" },
    { name: "foreground" },
    { name: "verbose", short: ["v"] },
    { name: "help", short: ["h"], refused: true },
    { name: "version", short: ["V"], refused: true },
  ],
};

export const timeout: Command = async (context) => {
  // Options may also follow DURATION; the command starts at the next operand.
  const occurrences: Occurrence[] = [];
  let operands: readonly string[];
  try {
    const before = parseCommandLine(context.argv, SPEC);
    occurrences.push(...before.occurrences);
    const [duration, ...rest] = before.operands;
    const after = parseCommandLine(rest, SPEC);
    occurrences.push(...after.occurrences);
    operands = duration === undefined ? [] : [duration, ...after.operands];
  } catch (error) {
    const failed = parseFailure(context, error, FAILED);
    if (failed !== null) return failed;
    throw error;
  }
  const [duration, name, ...args] = operands;
  if (duration === undefined || name === undefined) {
    const missing = duration === undefined ? "  <duration>\n  <command>...\n" : "  <command>...\n";
    context.diagnostic(
      encode(
        `error: the following required arguments were not provided:\n${missing}\nUsage: ${USAGE}\n\nFor more information, try '--help'.\n`,
      ),
    );
    return result(empty(), FAILED);
  }

  let signal = TERM;
  let preserve = false;
  let verbose = false;
  for (const occurrence of occurrences) {
    const value = occurrence.value ?? "";
    if (occurrence.name === "signal") {
      const number = signalNumber(value);
      if (number === null) return usageFailure(context, `'${value}': invalid signal`);
      signal = number;
    } else if (occurrence.name === "kill-after" && seconds(value) === null) {
      return usageFailure(context, `invalid time interval '${value}'`);
    } else if (occurrence.name === "preserve-status") {
      preserve = true;
    } else if (occurrence.name === "verbose") {
      verbose = true;
    }
  }
  const limit = seconds(duration);
  if (limit === null) return usageFailure(context, `invalid time interval '${duration}'`);

  if (SHELL_ONLY.has(name)) return notFound(context);
  const deadline = new Deadline(limit);
  const timedOutStatus = preserve ? 128 + signal : TIMED_OUT;
  const announce = (): void => {
    if (verbose) context.warn(`sending signal ${SIGNALS[signal]} to command '${name}'`);
  };

  // At the deadline the command is stopped: its next filesystem call fails, so
  // nothing it does afterwards reaches the filesystem the run returned.
  const stop = new AbortController();
  const starting = context.invoke(name, args, { stdin: context.stdin, signal: stop.signal });
  const started = await Promise.race([starting, deadline.expired]);
  if (started === EXPIRED) {
    stop.abort();
    void starting.then((late) => close(late?.stdout ?? null)).catch(() => {});
    announce();
    return result(empty(), timedOutStatus);
  }
  if (started === null) {
    deadline.clear();
    return notFound(context);
  }

  let expired = false;
  let begun = false;
  const inner = started.stdout;
  const expire = (): void => {
    expired = true;
    stop.abort();
    announce();
  };
  // Closing a command may still run it: a nested shell up to its first output, `find`
  // to the end of its walk. The deadline holds there too.
  const finish = async (): Promise<void> => {
    try {
      if (expired) return;
      const closing = close(inner);
      if ((await Promise.race([closing, deadline.expired])) !== EXPIRED) return;
      expire();
      void closing.catch(() => {});
    } finally {
      deadline.clear();
    }
  };
  const generated = (async function* () {
    begun = true;
    try {
      for (;;) {
        const pending = Promise.resolve(inner.next());
        const step = await Promise.race([pending, deadline.expired]);
        if (step === EXPIRED) {
          expire();
          // A pending step cannot be cancelled; close the stream once it settles.
          void pending.then(() => close(inner)).catch(() => {});
          return;
        }
        if (step.done === true) {
          deadline.clear();
          return;
        }
        yield step.value;
      }
    } finally {
      await finish();
    }
  })();
  // A consumer that never pulls (`timeout 5 cmd | true`) still ends the
  // deadline and the command.
  const stdout = owned(generated, () => (begun ? undefined : finish()));
  return {
    stdout,
    status: () => (expired ? timedOutStatus : started.status()),
    truncated: () => !expired && (started.truncated?.() ?? false),
  };
};

const EXPIRED = Symbol("expired");

/** A timer that resolves `expired` after the limit; never for 0 or infinity. */
class Deadline {
  readonly expired: Promise<typeof EXPIRED>;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(limit: number) {
    this.expired = new Promise((resolve) => {
      if (limit > 0 && Number.isFinite(limit)) {
        this.#timer = setTimeout(() => resolve(EXPIRED), limit * 1000);
      }
    });
  }

  clear(): void {
    clearTimeout(this.#timer);
  }
}

function seconds(text: string): number | null {
  const hexadecimal = HEXADECIMAL.exec(text);
  if (hexadecimal !== null) return Number.parseInt(hexadecimal[1] ?? "", 16);
  return intervalSeconds(text);
}

function signalNumber(text: string): number | null {
  if (/^[0-9]+$/.test(text)) {
    const number = Number(text);
    return number < SIGNALS.length ? number : null;
  }
  const name = text.toUpperCase().replace(/^SIG/, "");
  const index = SIGNALS.indexOf(name);
  return index === -1 ? null : index;
}

function usageFailure(context: CommandContext, message: string): CommandResult {
  context.warn(message);
  context.diagnostic(encode(TRY));
  return result(empty(), FAILED);
}

function notFound(context: CommandContext): CommandResult {
  context.warn("failed to execute process: No such file or directory (os error 2)");
  return result(empty(), NOT_FOUND);
}
