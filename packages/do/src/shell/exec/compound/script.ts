// The text of `bash -c`, run as a child process would run it: a new shell that
// gets the directory, the exported variables, and stdin, and gives back only
// output and a status. It is charged like a function call and counts toward
// the same depth, which bounds a script that runs itself (ADR-0027).

import { ShellSyntaxError } from "../../parse/ast.js";
import { parse } from "../../parse/parser.js";
import { planScript } from "../../plan/plan.js";
import type { Plan } from "../../plan/types.js";
import { rewinds } from "../bytes.js";
import { type CommandContext, type CommandResult, fail, type NestedScript } from "../context.js";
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
import { StreamCursor } from "./stdin.js";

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
  let plan: Plan;
  try {
    plan = planScript(parse(script.source));
  } catch (error) {
    if (!(error instanceof ShellSyntaxError)) throw error;
    return fail(context, error.message, SYNTAX_ERROR);
  }

  const input = context.stdin;
  const stdin =
    input === null
      ? null
      : new StreamCursor(
          input,
          runtime.fs.retained,
          context.redirected.stdinIno !== null || rewinds(input),
        );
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
    try {
      return yield* runList(plan, frame, runtime);
    } catch (error) {
      // Some refusals are known only once a word expands; they end this shell, not its parent.
      if (!(error instanceof ShellSyntaxError)) throw error;
      context.warn(error.message);
      const refused: Outcome = { status: SYNTAX_ERROR, flow: null };
      return refused;
    } finally {
      shell.release();
      if (runtime.signal?.aborted !== true) stdin?.handBack();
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
