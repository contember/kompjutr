// Lists and compound commands.
//
// Status follows Bash: a list's is its last selected pipeline's, an `if`
// with no branch taken is 0, a loop that ran no body is 0, and so is a `case`
// with no match or an empty body. `set -e` exits after a failed pipeline
// unless the failure is ignored — in an `if` condition, before a `&&` or
// `||`, or under `!` — and a group, `if`, `for`, or `case` that fails only
// through an ignored command does not exit either.

import type { Connector } from "../../parse/ast.js";
import type {
  Plan,
  PlannedCase,
  PlannedCompound,
  PlannedFor,
  PlannedIf,
  PlannedLoop,
  PlannedPipeline,
} from "../../plan/types.js";
import {
  type ExpandedArguments,
  ExpansionFailure,
  expandArguments,
  expandPattern,
  expandText,
} from "../arguments.js";
import { CommandStoppedError } from "../context.js";
import { matchesPattern } from "../expansion/operations.js";
import { utf8Locale } from "../expansion/segments.js";
import { ShellExpansion } from "../expansion/shell-expansion.js";
import { runPipeline } from "../pipeline.js";
import {
  copiedCall,
  deeper,
  EXIT,
  type Flow,
  type Frame,
  fatalStatus,
  type Outcome,
  type Runtime,
  reportedLine,
  reportUnbound,
  type Segments,
} from "./frame.js";

export async function* runList(plan: Plan, frame: Frame, runtime: Runtime): Segments {
  let status = frame.shell.status;
  let previous: Connector | null = null;
  for (const step of plan.steps) {
    if (runtime.signal?.aborted === true) throw new CommandStoppedError();
    const selected =
      previous === null || previous === ";" || (previous === "&&" ? status === 0 : status !== 0);
    previous = step.connector;
    if (!selected) continue;

    const ignored =
      frame.errexitIgnored || step.negated || step.connector === "&&" || step.connector === "||";
    const stepFrame =
      ignored === frame.errexitIgnored ? frame : { ...frame, errexitIgnored: ignored };
    const outcome = yield* runPipeline(step.pipeline, stepFrame, runtime);
    status = step.negated && outcome.flow === null ? negate(outcome.status) : outcome.status;
    frame.shell.status = status;
    if (outcome.flow !== null) return { status, flow: outcome.flow };
    if (
      !ignored &&
      frame.shell.options.errexit &&
      status !== 0 &&
      !(outcome.compoundRan && failsOnlyIgnored(step.pipeline))
    ) {
      return { status, flow: EXIT };
    }
  }
  return { status, flow: null };
}

export async function* runCompound(
  stage: PlannedCompound,
  outer: Frame,
  runtime: Runtime,
): Segments {
  const frame = deeper(outer);
  switch (stage.kind) {
    case "group":
      return yield* runList(stage.body, frame, runtime);
    case "subshell":
      return yield* runSubshell(stage.body, frame, runtime);
    case "if":
      return yield* runIf(stage, frame, runtime);
    case "for":
      return yield* runFor(stage, frame, runtime);
    case "while":
    case "until":
      return yield* runLoop(stage, frame, runtime);
    case "case":
      return yield* runCase(stage, frame, runtime);
    case "define":
      frame.shell.functions.set(stage.name, stage.body);
      return { status: 0, flow: null };
  }
}

/** A copy of the shell, with no enclosing loops; its `exit` ends only the copy. */
async function* runSubshell(body: Plan, frame: Frame, runtime: Runtime): Segments {
  const shell = frame.shell.clone(true);
  try {
    const outcome = yield* runList(
      body,
      {
        shell,
        io: frame.io,
        loops: 0,
        depth: frame.depth,
        errexitIgnored: frame.errexitIgnored,
        ...(frame.substitutionLine === undefined
          ? {}
          : { substitutionLine: frame.substitutionLine }),
        ...copiedCall(frame),
      },
      runtime,
    );
    return { status: outcome.status, flow: null };
  } finally {
    shell.release();
  }
}

async function* runIf(stage: PlannedIf, frame: Frame, runtime: Runtime): Segments {
  const conditionFrame = { ...frame, errexitIgnored: true };
  for (const clause of stage.clauses) {
    const condition = yield* runList(clause.condition, conditionFrame, runtime);
    if (condition.flow !== null) return condition;
    if (condition.status === 0) return yield* runList(clause.body, frame, runtime);
  }
  if (stage.otherwise !== null) return yield* runList(stage.otherwise, frame, runtime);
  return { status: 0, flow: null };
}

async function* runFor(stage: PlannedFor, frame: Frame, runtime: Runtime): Segments {
  let values: ExpandedArguments;
  const expansion = new ShellExpansion(
    frame,
    runtime,
    { stdin: frame.io.stdin, stderr: frame.io.stderr, line: reportedLine(frame, stage.line) },
    { last: null },
  );
  try {
    values = await expandArguments(stage.words, expansion);
  } catch (error) {
    if (!(error instanceof ExpansionFailure)) throw error;
    reportUnbound(frame, stage.line, error);
    return { status: fatalStatus(frame, error), flow: EXIT };
  }

  try {
    const body = { ...frame, loops: frame.loops + 1 };
    let status = 0;
    for (const value of values.argv) {
      runtime.loops.charge("for");
      frame.shell.variables.set(stage.name, value);
      const outcome: Outcome = yield* runList(stage.body, body, runtime);
      status = outcome.status;
      const leaving = leaveLoop(outcome);
      if (leaving !== null) return leaving;
      if (outcome.flow?.kind === "break") break;
    }
    return { status, flow: null };
  } finally {
    values.release();
  }
}

/**
 * Every return to the condition is charged, including one that `continue`
 * in the condition forces without running the body (ADR-0027).
 */
async function* runLoop(stage: PlannedLoop, frame: Frame, runtime: Runtime): Segments {
  const body = { ...frame, loops: frame.loops + 1 };
  const condition = { ...body, errexitIgnored: true };
  let status = 0;
  for (let pass = 0; ; pass++) {
    if (pass > 0) runtime.loops.charge(stage.kind);
    const tested: Outcome = yield* runList(stage.condition, condition, runtime);
    const left = leaveLoop(tested);
    if (left !== null) return left;
    if (tested.flow?.kind === "break") return { status: tested.status, flow: null };
    if (tested.flow?.kind === "continue") continue;
    if ((tested.status === 0) !== (stage.kind === "while")) return { status, flow: null };
    const outcome: Outcome = yield* runList(stage.body, body, runtime);
    status = outcome.status;
    const leaving = leaveLoop(outcome);
    if (leaving !== null) return leaving;
    if (outcome.flow?.kind === "break") return { status, flow: null };
  }
}

/** What leaves the loop and its enclosing constructs: `exit`, or `break N`/`continue N` past it. */
function leaveLoop(outcome: Outcome): Outcome | null {
  const flow: Flow | null = outcome.flow;
  if (flow === null) return null;
  if (flow.kind === "exit" || flow.kind === "return") return outcome;
  if (flow.levels > 1) {
    return { status: outcome.status, flow: { kind: flow.kind, levels: flow.levels - 1 } };
  }
  return null;
}

/**
 * Patterns expand in order, only until one matches. `;;` ends the command,
 * `;&` runs the next body without testing, and `;;&` tests the next item.
 */
async function* runCase(stage: PlannedCase, frame: Frame, runtime: Runtime): Segments {
  const expansion = new ShellExpansion(
    frame,
    runtime,
    { stdin: frame.io.stdin, stderr: frame.io.stderr, line: reportedLine(frame, stage.line) },
    { last: null },
  );
  const utf8 = utf8Locale(expansion.parameters);
  const fail = (error: unknown): Outcome => {
    if (!(error instanceof ExpansionFailure)) throw error;
    reportUnbound(frame, stage.line, error);
    return { status: fatalStatus(frame, error), flow: EXIT };
  };
  let subject: string;
  try {
    subject = await expandText(stage.word, expansion);
  } catch (error) {
    return fail(error);
  }

  let status = 0;
  let selected = false;
  for (const item of stage.items) {
    if (!selected) {
      try {
        for (const pattern of item.patterns) {
          selected = matchesPattern(subject, await expandPattern(pattern, expansion), utf8);
          if (selected) break;
        }
      } catch (error) {
        return fail(error);
      }
      if (!selected) continue;
    }
    const outcome: Outcome =
      item.body.steps.length === 0
        ? { status: 0, flow: null }
        : yield* runList(item.body, frame, runtime);
    if (outcome.flow !== null) return outcome;
    status = outcome.status;
    if (item.terminator === ";;") break;
    selected = item.terminator === ";&";
  }
  return { status, flow: null };
}

/**
 * A group, `if`, `for`, or `case` whose body ran returns non-zero under `set -e`
 * only when the failure inside it was ignored; Bash does not exit for that.
 * A failed redirection on it, a subshell, and a multi-stage pipeline do exit.
 */
function failsOnlyIgnored(pipeline: PlannedPipeline): boolean {
  const [only, ...rest] = pipeline.commands;
  return (
    rest.length === 0 &&
    only !== undefined &&
    (only.kind === "group" ||
      only.kind === "if" ||
      only.kind === "for" ||
      only.kind === "while" ||
      only.kind === "until" ||
      only.kind === "case")
  );
}

function negate(status: number): number {
  return status === 0 ? 1 : 0;
}
