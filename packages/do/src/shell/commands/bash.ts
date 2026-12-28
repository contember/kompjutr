// `bash -c` and `sh -c`: the options before the script, in Bash's shape. The
// executor runs the script (exec/compound/script.ts). Both names run this
// shell, so `sh` is Bash called `sh`, not dash. A script file and a script on
// stdin are refused by name.

import { BASH_OPTION_NAMES, OPTION_LETTERS, OPTION_NAMES } from "../exec/compound/options.js";
import { type Command, type CommandContext, fail } from "../exec/context.js";
import { UsageError } from "./flags.js";

/** They choose startup files, and this shell reads none. */
const STARTUP_OPTIONS = new Set(["--login", "--noprofile", "--norc"]);

interface Invocation {
  /** Whether `-c` was given. */
  readonly command: boolean;
  readonly options: { errexit: boolean; nounset: boolean; pipefail: boolean };
  readonly operands: readonly string[];
}

function nested(shell: "bash" | "sh"): Command {
  return (context: CommandContext) => {
    const { command, options, operands } = parseInvocation(context.argv);
    const [first, ...rest] = operands;
    if (!command) {
      return fail(
        context,
        first === undefined
          ? `reading a script from standard input is not supported; use ${shell} -c SCRIPT`
          : `running a script file is not supported; use ${shell} -c "$(cat FILE)" FILE [ARG]...`,
        2,
      );
    }
    if (first === undefined) return fail(context, "-c: option requires an argument", 2);
    const [name = shell, ...args] = rest;
    return context.runScript({ command: shell, name, source: first, args, options });
  };
}

function parseInvocation(argv: readonly string[]): Invocation {
  const options = { errexit: false, nounset: false, pipefail: false };
  let command = false;
  let index = 0;
  let long = 0;
  for (; index < argv.length; index++) {
    const word = argv[index] ?? "";
    if (word === "--" || word === "-") {
      index++;
      break;
    }
    // As in Bash, a long option comes before the short ones.
    if (index === long && STARTUP_OPTIONS.has(word)) {
      long++;
      continue;
    }
    if (word.startsWith("--")) throw new UsageError(`${word} is not supported`);
    const sign = word.charAt(0);
    if ((sign !== "-" && sign !== "+") || word.length < 2) break;
    for (const letter of word.slice(1)) {
      if (sign === "-" && letter === "c") {
        command = true;
      } else if (letter === "o") {
        index++;
        const name = argv[index];
        if (name === undefined) {
          throw new UsageError(`${sign}o without an option name is not supported`);
        }
        const option = OPTION_NAMES.get(name);
        if (option === undefined) {
          throw new UsageError(
            BASH_OPTION_NAMES.has(name)
              ? `${sign}o ${name} is not supported`
              : `${name}: invalid option name`,
          );
        }
        options[option] = sign === "-";
      } else if (letter !== "l" || sign !== "-") {
        const option = OPTION_LETTERS.get(letter);
        if (option === undefined) throw new UsageError(`${sign}${letter} is not supported`);
        options[option] = sign === "-";
      }
    }
  }
  return { command, options, operands: argv.slice(index) };
}

export const nestedShells: ReadonlyArray<readonly [string, Command]> = [
  ["bash", nested("bash")],
  ["sh", nested("sh")],
];
