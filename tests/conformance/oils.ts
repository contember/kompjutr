// Oils spec tests (Apache-2.0), run differentially: each case body runs in the
// host bash and in kompjutr, and agrees when stdout and the exit status match.
// Oils' own per-shell expectations are not used; bash is the oracle, as in the
// parity suites. A case is eligible only when bash exits 0, because a bash
// failure and a kompjutr refusal often agree by accident.

import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SuiteResult } from "./baseline.js";
import { CASE_TIMEOUT_MS, describeFailure, runCase, sameBytes } from "./shell.js";

const ENV = { PATH: "/usr/bin:/bin", HOME: "/home/agent", LC_ALL: "C", TZ: "UTC", SH: "bash" };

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
  for (const file of readdirSync(specDirectory)
    .filter((name) => name.endsWith(".test.sh"))
    .sort()) {
    for (const spec of parseSpecFile(file, readFileSync(join(specDirectory, file), "utf8"))) {
      if (!filter(spec.id)) continue;
      const scratch = mkdtempSync(join(tmpdir(), "kompjutr-oils-"));
      const bash = spawnSync("bash", ["--noprofile", "--norc", "-c", spec.body], {
        cwd: scratch,
        env: ENV,
        input: "",
        timeout: CASE_TIMEOUT_MS,
        maxBuffer: 1 << 24,
      });
      rmSync(scratch, { recursive: true, force: true });
      if (bash.status !== 0) continue;
      eligible.push(spec.id);
      const outcome = await runCase({ cwd: "/work", files: [], source: spec.body, env: ENV });
      if (
        outcome.kind === "ran" &&
        outcome.run.exitCode === 0 &&
        sameBytes(outcome.run.stdout, bash.stdout)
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
  return { suite: "oils", eligible, passed, failures };
}
