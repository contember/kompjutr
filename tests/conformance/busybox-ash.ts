// BusyBox `shell/ash_test`: each `X.tests` script with its `X.right` output.
// A test is eligible when both the host BusyBox ash and the host bash produce
// `X.right`; kompjutr runs the script as `{ … } 2>&1` over a seeded copy of its
// directory and must produce the same bytes. The suite is fetched, never copied
// into the repository (GPLv2).

import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { WriteEntry } from "../../packages/do/src/fs/types.js";
import type { SuiteResult } from "./baseline.js";
import { describeFailure, runCase, sameBytes } from "./shell.js";

const HOST_TIMEOUT_MS = 20_000;
const SEED_LIMIT = 512 * 1024;
const HELPERS = ["printenv", "recho", "zecho"];

interface AshTest {
  readonly id: string;
  readonly directory: string;
  readonly script: string;
  readonly right: Uint8Array;
}

export async function runBusyboxAsh(
  root: string,
  filter: (id: string) => boolean,
): Promise<SuiteResult> {
  const source = join(root, "shell", "ash_test");
  const scratch = mkdtempSync(join(tmpdir(), "kompjutr-ash-"));
  try {
    const bin = join(scratch, "bin");
    mkdirSync(bin);
    for (const helper of HELPERS) {
      const built = spawnSync(
        "gcc",
        ["-O2", "-std=gnu89", "-w", "-o", join(bin, helper), join(source, `${helper}.c`)],
        { stdio: "inherit" },
      );
      if (built.status !== 0) throw new Error(`gcc failed for ${helper}.c`);
    }
    symlinkSync(busyboxPath(), join(bin, "ash"));
    const tests = listTests(source).filter((test) => filter(test.id));
    const ash = hostPasses(source, join(scratch, "ash"), bin, join(bin, "ash"), tests);
    const bash = hostPasses(source, join(scratch, "bash"), bin, "/usr/bin/bash", tests);

    const eligible: string[] = [];
    const passed: string[] = [];
    const failures = new Map<string, string>();
    for (const test of tests) {
      if (!ash.has(test.id) || !bash.has(test.id)) continue;
      eligible.push(test.id);
      const cwd = `/ash/${test.directory}`;
      const outcome = await runCase({
        cwd,
        files: seedFiles(join(source, test.directory), cwd),
        source: `{\n${test.script}\n} 2>&1`,
        env: { THIS_SH: "/bin/sh", PATH: "/usr/bin:/bin", HOME: "/root", LC_ALL: "C" },
      });
      if (
        outcome.kind === "ran" &&
        sameBytes(merged(outcome.run.stdout, outcome.run.stderr), test.right)
      ) {
        passed.push(test.id);
      } else {
        failures.set(
          test.id,
          outcome.kind === "ran" ? firstLine(outcome.run) : describeFailure(outcome),
        );
      }
    }
    return { suite: "busybox-ash", eligible, passed, failures };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function listTests(source: string): AshTest[] {
  const tests: AshTest[] = [];
  for (const directory of readdirSync(source)
    .filter((name) => name.startsWith("ash-"))
    .sort()) {
    const names = readdirSync(join(source, directory));
    for (const name of names.filter((candidate) => candidate.endsWith(".tests")).sort()) {
      const base = name.slice(0, -".tests".length);
      if (!names.includes(`${base}.right`)) continue;
      tests.push({
        id: `${directory}/${name}`,
        directory,
        script: readFileSync(join(source, directory, name), "utf8"),
        right: readFileSync(join(source, directory, `${base}.right`)),
      });
    }
  }
  return tests;
}

/** Run every test under one host shell, in its own copy of the suite, as `run-all` does. */
function hostPasses(
  source: string,
  copy: string,
  bin: string,
  shell: string,
  tests: readonly AshTest[],
): Set<string> {
  cpSync(source, copy, { recursive: true });
  const env: Record<string, string> = {
    PATH: `${bin}:/usr/bin:/bin`,
    THIS_SH: shell,
    HOME: "/root",
  };
  const passes = new Set<string>();
  for (const test of tests) {
    const run = spawnSync(
      "/bin/sh",
      ["-c", '"$THIS_SH" "./$1" 2>&1', "sh", test.id.slice(test.directory.length + 1)],
      {
        cwd: join(copy, test.directory),
        env,
        input: "",
        timeout: HOST_TIMEOUT_MS,
        maxBuffer: 1 << 24,
      },
    );
    if (run.error !== undefined && run.signal === null) throw run.error;
    if (sameBytes(normalizeHost(run.stdout), test.right)) passes.add(test.id);
  }
  return passes;
}

/** The two filters `run-all` applies to host output. */
function normalizeHost(output: Uint8Array): Uint8Array {
  const lines = Buffer.from(output).toString("latin1").split("\n");
  const kept = lines
    .filter((line) => line !== "ash: using fallback suid method")
    .map((line) => (line.includes(": invalid option ") ? line.replaceAll("'", "") : line));
  return Buffer.from(kept.join("\n"), "latin1");
}

function seedFiles(directory: string, cwd: string): WriteEntry[] {
  const entries: WriteEntry[] = [];
  for (const name of readdirSync(directory)) {
    const stat = statSync(join(directory, name));
    if (!stat.isFile() || stat.size >= SEED_LIMIT) continue;
    entries.push({
      path: `${cwd}/${name}`,
      bytes: readFileSync(join(directory, name)),
      mode: stat.mode & 0o777,
    });
  }
  return entries;
}

function merged(stdout: Uint8Array, stderr: Uint8Array): Uint8Array {
  return Buffer.concat([Buffer.from(stdout), Buffer.from(stderr)]);
}

function firstLine(run: {
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
  readonly exitCode: number;
}): string {
  const text = new TextDecoder().decode(merged(run.stdout, run.stderr));
  const refusal = /^kompjutr: (.*)$/m.exec(text);
  return refusal?.[1] !== undefined
    ? `refused: ${refusal[1].slice(0, 120)}`
    : `output differs (exit ${run.exitCode})`;
}

export function busyboxPath(): string {
  const which = spawnSync("sh", ["-c", "command -v busybox"], { encoding: "utf8" });
  const path = which.stdout.trim();
  if (which.status !== 0 || path === "")
    throw new Error("the conformance suites need busybox on PATH");
  return path;
}
