// The text of `bash -c`, run as a child process would run it: a new shell that
// gets the directory, the exported variables, and stdin, and gives back only
// output and a status. It is charged like a function call and counts toward
// the same depth, which bounds a script that runs itself (ADR-0027).

import { ShellSyntaxError } from "../../parse/ast.js";
import { parse } from "../../parse/parser.js";
import { planScript } from "../../plan/plan.js";
import type { Plan } from "../../plan/types.js";
import { empty, encode } from "../bytes.js";
import { type CommandContext, type CommandResult, type NestedScript, result } from "../context.js";
import {
  type Frame,
  nextDepth,
  type Outcome,
  type OutputLimits,
  type Runtime,
  type Segments,
} from "./frame.js";
import { runRoutedCompound } from "./routed.js";
import { runList } from "./run.js";
import { ShellState, Variables } from "./state.js";
import { InheritedStdin } from "./stdin.js";

/** What Bash returns for a script it cannot parse. */
const SYNTAX_ERROR = 2;

export function runScript(
  script: NestedScript,
  context: CommandContext,
  limits: OutputLimits,
  outerDepth: number,
  runtime: Runtime,
): CommandResult {
  runtime.loops.charge(script.command);
  const depth = nextDepth(outerDepth);
  // Bash names `$0` here too, not the command.
  const refuse = (error: ShellSyntaxError): void =>
    context.diagnostic(encode(`${script.name}: ${error.message}\n`));
  let plan: Plan;
  try {
    plan = planScript(parse(script.source));
  } catch (error) {
    if (!(error instanceof ShellSyntaxError)) throw error;
    refuse(error);
    return result(empty(), SYNTAX_ERROR);
  }

  const input = context.stdin;
  const stdin = input === null ? null : new InheritedStdin(input, context);
  const shell = new ShellState(
    context.directory,
    0,
    { ...script.options },
    new Variables(context.env, runtime.fs.retained),
    false,
    new Map(),
    script.args,
    script.name,
  );
  const body = async function* (frame: Frame): Segments {
    stdin?.open();
    try {
      return yield* runList(plan, frame, runtime);
    } catch (error) {
      // Some refusals are known only once a word expands; they end this shell, not its parent.
      if (!(error instanceof ShellSyntaxError)) throw error;
      refuse(error);
      const refused: Outcome = { status: SYNTAX_ERROR, flow: null };
      return refused;
    } finally {
      shell.release();
      await stdin?.close();
    }
  };
  const run = runRoutedCompound(
    body,
    context,
    limits,
    { shell, loops: 0, depth, errexitIgnored: false },
    stdin,
  );
  return { ...run.result, truncated: () => runtime.truncated };
}
