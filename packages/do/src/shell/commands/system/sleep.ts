// `sleep` waits for real. One shell run is one Durable Object request, so the
// run's sleeps share one capped allowance (`exec/limits.ts`, ADR-0027).

import { empty, encode } from "../../exec/bytes.js";
import { type Command, result } from "../../exec/context.js";
import { MAX_SLEEP_SECONDS } from "../../exec/limits.js";
import { type CommandSpec, parseCommandLine, parseFailure } from "./clap.js";

const FAILED = 1;
const TRY = "Try 'sleep --help' for more information.\n";
const INTERVAL = /^\s*\+?([0-9]+\.?[0-9]*|\.[0-9]+)([eE][+-]?[0-9]+)?([smhd]?)$/;
const INFINITE = /^\s*\+?inf(inity)?[smhd]?$/i;
const HEXADECIMAL = /^\s*\+?0[xX]/;
const UNIT_SECONDS: Readonly<Record<string, number>> = { "": 1, s: 1, m: 60, h: 3600, d: 86_400 };

const SPEC: CommandSpec = {
  usage: "sleep NUMBER[SUFFIX]...\n       sleep OPTION",
  options: [
    { name: "help", short: ["h"], refused: true },
    { name: "version", short: ["V"], refused: true },
  ],
};

/** `NUMBER[SUFFIX]` in seconds, `inf` as infinity, or null when malformed. */
export function intervalSeconds(operand: string): number | null {
  if (INFINITE.test(operand)) return Number.POSITIVE_INFINITY;
  const match = INTERVAL.exec(operand);
  if (match === null) return null;
  const [, mantissa = "0", exponent = "", unit = ""] = match;
  return Number(`${mantissa}${exponent}`) * (UNIT_SECONDS[unit] ?? 1);
}

export const sleep: Command = async (context) => {
  let operands: readonly string[];
  try {
    operands = parseCommandLine(context.argv, SPEC).operands;
  } catch (error) {
    const failed = parseFailure(context, error, FAILED);
    if (failed !== null) return failed;
    throw error;
  }
  if (operands.length === 0) {
    context.warn("missing operand");
    context.diagnostic(encode(TRY));
    return result(empty(), FAILED);
  }

  let total = 0;
  const invalid: string[] = [];
  for (const operand of operands) {
    if (HEXADECIMAL.test(operand)) {
      context.warn(`hexadecimal interval '${operand}' is not supported`);
      return result(empty(), FAILED);
    }
    const interval = intervalSeconds(operand);
    if (interval === null) invalid.push(operand);
    else total += interval;
  }
  if (invalid.length > 0) {
    for (const operand of invalid) context.warn(`invalid time interval '${operand}'`);
    context.diagnostic(encode(TRY));
    return result(empty(), FAILED);
  }
  const left = context.waits.remainingSeconds;
  if (total > left) {
    const allowance =
      left === MAX_SLEEP_SECONDS
        ? `the ${MAX_SLEEP_SECONDS}-second limit`
        : `the ${left} seconds left of the run's ${MAX_SLEEP_SECONDS}-second limit`;
    context.warn(
      `total interval of ${total} seconds exceeds ${allowance}: one shell run must finish inside one Durable Object request`,
    );
    return result(empty(), FAILED);
  }

  // A stopped sleep clears its timer, so nothing outlives the run that gave up on it.
  const signal = context.signal;
  const started = Date.now();
  await new Promise<void>((resolve) => {
    if (signal?.aborted === true) return resolve();
    const timer = setTimeout(resolve, total * 1000);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
  context.waits.spend(Math.min(total * 1000, Date.now() - started));
  return result(empty());
};
