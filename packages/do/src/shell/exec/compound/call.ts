// A function call. The definition's body runs as a one-stage pipeline in the
// caller's shell, so its redirections expand at every call and see the call's
// `$1`…; it starts outside every loop. The call is charged to the run's
// iteration budget and depth before anything of the body expands, which is
// what bounds recursion through a redirection target (ADR-0027).

import type { PlannedCompound } from "../../plan/types.js";
import { runPipeline } from "../pipeline.js";
import { type CallScope, deeper, type Frame, type Runtime, type Segments } from "./frame.js";

export interface FunctionCall {
  readonly name: string;
  readonly body: PlannedCompound;
  /** The call's positional parameters, reserved by the stage until it settles. */
  readonly argv: readonly string[];
}

export async function* runCall(call: FunctionCall, outer: Frame, runtime: Runtime): Segments {
  runtime.loops.charge(call.name);
  const inner = deeper(outer);
  const shell = inner.shell;
  const scope: CallScope = { variables: shell.variables, localized: new Set(), restores: [] };
  // Diagnostics inside name the body's own lines, not an enclosing substitution's.
  const frame: Frame = {
    shell,
    io: inner.io,
    loops: 0,
    depth: inner.depth,
    errexitIgnored: inner.errexitIgnored,
    call: scope,
  };
  const outerPositional = shell.positional;
  shell.positional = call.argv;
  try {
    const outcome = yield* runPipeline(
      { commands: [call.body], limitHint: null, fusions: [] },
      frame,
      runtime,
    );
    if (outcome.flow?.kind === "return") return { status: outcome.status, flow: null };
    return { status: outcome.status, flow: outcome.flow };
  } finally {
    shell.positional = outerPositional;
    for (const restore of scope.restores.reverse()) restore();
  }
}
