// What a script asks of its host: `printenv`, `uname`, `whoami`, `nproc`, in
// uutils' shape. The shell runs in one isolate with no kernel of its own, so
// these answer for the machine scripts expect: Linux, one processor, and the
// user the environment names. Anything that would invent more is refused.

import { empty, encode, one } from "../../exec/bytes.js";
import { type Command, type CommandResult, result } from "../../exec/context.js";
import { type CommandSpec, parseCommandLine, parseFailure } from "./clap.js";

const PRINTENV: CommandSpec = {
  usage: "printenv [OPTION]... [VARIABLE]...",
  options: [
    { name: "null", short: ["0"] },
    { name: "help", short: ["h"], refused: true },
    { name: "version", short: ["V"], refused: true },
  ],
};

export const printenv: Command = (context) => {
  let parsed: ReturnType<typeof parseCommandLine>;
  try {
    parsed = parseCommandLine(context.argv, PRINTENV);
  } catch (error) {
    const failed = parseFailure(context, error, 2);
    if (failed !== null) return failed;
    throw error;
  }
  const terminator = parsed.occurrences.length > 0 ? "\0" : "\n";
  const env = context.env ?? {};
  if (parsed.operands.length === 0) {
    let text = "";
    for (const [name, value] of Object.entries(env)) text += `${name}=${value}${terminator}`;
    return result(one(encode(text)));
  }
  let text = "";
  let missing = false;
  for (const name of parsed.operands) {
    const value = Object.hasOwn(env, name) ? env[name] : undefined;
    if (value === undefined) missing = true;
    else text += `${value}${terminator}`;
  }
  return result(one(encode(text)), missing ? 1 : 0);
};

const UNAME: CommandSpec = {
  usage: "uname [OPTION]...",
  options: [
    { name: "kernel-name", short: ["s"] },
    { name: "operating-system", short: ["o"] },
    { name: "all", short: ["a"], refused: true },
    { name: "nodename", short: ["n"], refused: true },
    { name: "kernel-release", short: ["r"], refused: true },
    { name: "kernel-version", short: ["v"], refused: true },
    { name: "machine", short: ["m"], refused: true },
    { name: "processor", short: ["p"], refused: true },
    { name: "hardware-platform", short: ["i"], refused: true },
    { name: "help", short: ["h"], refused: true },
    { name: "version", short: ["V"], refused: true },
  ],
};

export const uname: Command = (context) => {
  let parsed: ReturnType<typeof parseCommandLine>;
  try {
    parsed = parseCommandLine(context.argv, UNAME);
  } catch (error) {
    const failed = parseFailure(context, error, 1);
    if (failed !== null) return failed;
    throw error;
  }
  if (parsed.operands.length > 0)
    return unexpected(context, parsed.operands[0] ?? "", UNAME.usage ?? "");
  const names = new Set(parsed.occurrences.map((occurrence) => occurrence.name));
  const fields: string[] = [];
  if (names.has("kernel-name") || !names.has("operating-system")) fields.push("Linux");
  if (names.has("operating-system")) fields.push("GNU/Linux");
  return result(one(encode(`${fields.join(" ")}\n`)));
};

export const whoami: Command = (context) => {
  if (context.argv.length > 0) {
    // uutils prints its own placeholder usage line here.
    return unexpected(context, context.argv[0] ?? "", "whoami-usage");
  }
  const user = context.env?.USER ?? context.env?.LOGNAME;
  if (user === undefined || user === "") {
    context.warn("the environment names no user (USER or LOGNAME)");
    return result(empty(), 1);
  }
  return result(one(encode(`${user}\n`)));
};

const NPROC: CommandSpec = {
  usage: "nproc [OPTIONS]...",
  options: [
    { name: "all" },
    { name: "ignore", value: "required", valueName: "N" },
    { name: "help", short: ["h"], refused: true },
    { name: "version", short: ["V"], refused: true },
  ],
};

export const nproc: Command = (context) => {
  let parsed: ReturnType<typeof parseCommandLine>;
  try {
    parsed = parseCommandLine(context.argv, NPROC);
  } catch (error) {
    const failed = parseFailure(context, error, 1);
    if (failed !== null) return failed;
    throw error;
  }
  if (parsed.operands.length > 0) {
    return unexpected(context, parsed.operands[0] ?? "", NPROC.usage ?? "");
  }
  for (const occurrence of parsed.occurrences) {
    if (occurrence.name === "ignore" && !/^[0-9]+$/.test(occurrence.value ?? "")) {
      context.warn(
        `'${occurrence.value ?? ""}' is not a valid number: invalid digit found in string`,
      );
      return result(empty(), 1);
    }
  }
  // One isolate is one processor, and --ignore never goes below one.
  return result(one(encode("1\n")));
};

function unexpected(
  context: Parameters<Command>[0],
  argument: string,
  usage: string,
): CommandResult {
  context.diagnostic(
    encode(
      `error: unexpected argument '${argument}' found\n\nUsage: ${usage}\n\nFor more information, try '--help'.\n`,
    ),
  );
  return result(empty(), 1);
}
