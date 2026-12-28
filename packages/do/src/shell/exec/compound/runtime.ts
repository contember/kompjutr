// What one shell process runs with. A nested one (`bash -c`) shares the run's
// budgets and gets its own stop signal and truncation flag.

import { type BoundedFs, CommandStoppedError } from "../context.js";
import { runCall } from "./call.js";
import type { Runtime } from "./frame.js";
import { runCompound } from "./run.js";
import { runScript } from "./script.js";
import { runSubstitution } from "./substitution.js";

type SharedRuntime = Pick<Runtime, "commands" | "replaced" | "loops" | "waits" | "now">;

/**
 * Pipelines that never wait would keep the timer behind the signal from firing. A turn of
 * the event loop costs about a millisecond, so not every pipeline takes one. Nested
 * shells count together: each may run only a few.
 */
const PIPELINES_PER_TURN = 64;

export function createRuntime(
  shared: SharedRuntime,
  fs: BoundedFs,
  signal?: AbortSignal,
  turns = { pipelines: 0 },
): Runtime {
  const { commands, replaced, loops, waits, now } = shared;
  const runtime: Runtime = {
    fs,
    commands,
    replaced,
    loops,
    waits,
    now,
    truncated: false,
    compound: (stage, frame) => runCompound(stage, frame, runtime),
    substitute: (body, frame, io) => runSubstitution(body, frame, io, runtime),
    call: (call, frame) => runCall(call, frame, runtime),
    script: (script, context, limits, depth) =>
      runScript(
        script,
        context,
        limits,
        depth,
        createRuntime(shared, context.fs, context.signal, turns),
      ),
    checkStop: async () => {
      if (signal === undefined) return;
      turns.pipelines++;
      if (turns.pipelines % PIPELINES_PER_TURN === 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
      if (signal.aborted) throw new CommandStoppedError();
    },
    ...(signal === undefined ? {} : { signal }),
  };
  return runtime;
}
