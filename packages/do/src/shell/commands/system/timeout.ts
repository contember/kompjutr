// `timeout` in uutils' shape. The command runs through the invoke seam with
// this stage's stdin. The limit is wall-clock time, raced against the
// command's start and against each output chunk, so a command that waits
// (`sleep`) is cut off. A stage here runs only while its consumer pulls, where
// Bash's writes ahead into the pipe, so the consumer's own time does not count.
// A command busy without yielding finishes that step first; the operation
// budget bounds the step.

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
/** The longest delay a timer takes, 24 days; a longer one would fire at once. */
const TIMER_MAX = 2 ** 31 - 1;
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
  let started: CommandResult | null | typeof EXPIRED;
  let starting: Promise<CommandResult | null>;
  deadline.run();
  try {
    starting = context.invoke(name, args, { stdin: context.stdin, signal: stop.signal });
    started = await Promise.race([starting, deadline.expired]);
  } finally {
    deadline.pause();
  }
  if (started === EXPIRED) {
    stop.abort();
    void starting.then((late) => close(late?.stdout ?? null)).catch(() => {});
    announce();
    return result(empty(), timedOutStatus);
  }
  if (started === null) return notFound(context);

  let expired = false;
  let begun = false;
  let ended = false;
  const inner = started.stdout;
  const expire = (): void => {
    expired = true;
    stop.abort();
    announce();
  };
  // Closing a command may still run it: a nested shell up to its first output, `find`
  // to the end of its walk. The deadline holds there too.
  const finish = async (): Promise<void> => {
    if (expired || ended) return;
    deadline.run();
    try {
      const closing = close(inner);
      if ((await Promise.race([closing, deadline.expired])) !== EXPIRED) return;
      expire();
      void closing.catch(() => {});
    } finally {
      deadline.pause();
    }
  };
  const generated = (async function* () {
    begun = true;
    try {
      for (;;) {
        let step: IteratorResult<Uint8Array, void> | typeof EXPIRED = EXPIRED;
        let pending: Promise<unknown> = Promise.resolve();
        // A synchronous step always wins the race, so used-up time is checked first.
        if (!deadline.usedUp) {
          deadline.run();
          try {
            const next = Promise.resolve(inner.next());
            pending = next;
            step = await Promise.race([next, deadline.expired]);
          } finally {
            deadline.pause();
          }
        }
        if (step === EXPIRED) {
          expire();
          // A pending step cannot be cancelled; close the stream once it settles.
          void pending.then(() => close(inner)).catch(() => {});
          return;
        }
        if (step.done === true) {
          ended = true;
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

/** Resolves `expired` once it ran for the limit in total; never for 0 or infinity. */
class Deadline {
  readonly expired: Promise<typeof EXPIRED>;
  #expire: () => void = () => {};
  #left: number;
  #since = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(limit: number) {
    this.#left = limit > 0 ? limit * 1000 : Number.POSITIVE_INFINITY;
    this.expired = new Promise((resolve) => {
      this.#expire = () => resolve(EXPIRED);
    });
  }

  get usedUp(): boolean {
    return this.#left <= 0;
  }

  run(): void {
    if (this.#left === Number.POSITIVE_INFINITY) return;
    this.#since = performance.now();
    // Time already used up without a turn of the event loop must not wait for one.
    if (this.usedUp) this.#expire();
    else this.#timer = setTimeout(this.#expire, Math.min(this.#left, TIMER_MAX));
  }

  pause(): void {
    clearTimeout(this.#timer);
    this.#left -= performance.now() - this.#since;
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
