// Oils spec tests (Apache-2.0), run differentially: each case body runs in the
// host bash and in kompjutr, and agrees when stdout and the exit status match.
// Oils' own per-shell expectations are not used; bash is the oracle, as in the
// parity suites. A case is eligible only when bash exits 0, because a bash
// failure and a kompjutr refusal often agree by accident.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SuiteResult } from "./baseline.js";
import { CASE_TIMEOUT_MS, describeFailure, runCase, sameBytes } from "./shell.js";

const BASE_ENV = { PATH: "/usr/bin:/bin", HOME: "/home/agent", LC_ALL: "C", TZ: "UTC", SH: "bash" };

/** One run's fixed paths, the same in bash and in kompjutr, so `pwd` and `$TMP` agree. */
interface Place {
  readonly work: string;
  readonly tmp: string;
  readonly env: Record<string, string>;
}

export interface SpecCase {
  readonly id: string;
  readonly body: string;
}

export function parseSpecFile(file: string, text: string): SpecCase[] {
  const cases: SpecCase[] = [];
  const parts = text.split(/^#### /m).slice(1);
  for (const [index, part] of parts.entries()) {
    const lines = part.split("\n").slice(1);
    const body: string[] = [];
    let inBlock = false;
    for (const line of lines) {
      if (inBlock) {
        if (line.startsWith("## END")) inBlock = false;
        continue;
      }
      if (line.startsWith("## ")) {
        if (/(STDOUT|STDERR):\s*$/.test(line)) inBlock = true;
        continue;
      }
      body.push(line);
    }
    cases.push({ id: `${file}#${index + 1}`, body: body.join("\n") });
  }
  return cases;
}

export async function runOils(root: string, filter: (id: string) => boolean): Promise<SuiteResult> {
  const specDirectory = join(root, "spec");
  const eligible: string[] = [];
  const passed: string[] = [];
  const failures = new Map<string, string>();
  const scratch = mkdtempSync(join(tmpdir(), "kompjutr-oils-"));
  // Oils' own harness sets `TMP` per case; bodies write `$TMP/x`, which without
  // it means `/x`.
  const place: Place = {
    work: join(scratch, "work"),
    tmp: join(scratch, "tmp"),
    env: { ...BASE_ENV, TMP: join(scratch, "tmp") },
  };
  try {
    for (const file of readdirSync(specDirectory)
      .filter((name) => name.endsWith(".test.sh"))
      .sort()) {
      for (const spec of parseSpecFile(file, readFileSync(join(specDirectory, file), "utf8"))) {
        if (!filter(spec.id)) continue;
        // Twice: a body whose output differs between two bash runs (time, pids,
        // random) is no oracle.
        const first = runBash(spec.body, place);
        if (first === null) continue;
        const second = runBash(spec.body, place);
        if (second === null || !sameBytes(first, second)) continue;
        eligible.push(spec.id);
        const outcome = await runCase({
          cwd: place.work,
          files: [],
          directories: [place.tmp],
          source: spec.body,
          env: place.env,
        });
        if (
          outcome.kind === "ran" &&
          outcome.run.exitCode === 0 &&
          sameBytes(outcome.run.stdout, first)
        ) {
          passed.push(spec.id);
        } else {
          failures.set(
            spec.id,
            outcome.kind === "ran" && outcome.run.exitCode === 0
              ? "stdout differs"
              : describeFailure(outcome),
          );
        }
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return { suite: "oils", eligible, passed, failures };
}

/** Bash's stdout when the body exits 0, else null. Throws when bash did not run. */
function runBash(body: string, place: Place): Uint8Array | null {
  for (const directory of [place.work, place.tmp]) {
    rmSync(directory, { recursive: true, force: true });
    mkdirSync(directory);
  }
  const bash = spawnSync("bash", ["--noprofile", "--norc", "-c", body], {
    cwd: place.work,
    env: place.env,
    input: "",
    timeout: CASE_TIMEOUT_MS,
    maxBuffer: 1 << 24,
  });
  // A timeout carries a signal; an error without one means bash never started.
  if (bash.error !== undefined && bash.signal === null) throw bash.error;
  return bash.status === 0 ? bash.stdout : null;
}
