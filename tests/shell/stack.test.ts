// The stack witness for the dynamic nesting cap (ADR-0027). Each script sits
// exactly at its caps and must finish instead of throwing a RangeError, under
// Node and under workerd; one level more fails cleanly with exit 2. The
// headroom numbers measured with the cap doubled are recorded in the ADR.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createFilesystem } from "../../packages/do/src/fs/filesystem.js";
import { createShell } from "../../packages/do/src/shell/index.js";
import { NESTING_MAX } from "../../packages/do/src/shell/parse/nesting.js";
import { TestDatabase } from "../helpers/db.js";
import { startWorkerdServer } from "../helpers/server-workerd.js";

// Arithmetic's own caps: a 128-variable chain, and 160 levels of nesting
// counted over variables and parentheses together.
const CHAIN = 128;
const PARENTHESES = 32;

interface Witness {
  readonly label: string;
  readonly atCap: string;
  readonly pastCap: string;
  readonly stdout: string;
}

/**
 * Recursion to the dynamic cap, four levels per call (the call, its body
 * group, `if`, and a substitution), with a word at the innermost level that
 * nests `${…}` to the parser's cap around arithmetic at its nesting cap.
 */
function composite(calls: number, braces: number): string {
  const chain = Array.from({ length: CHAIN }, (_, index) =>
    index === CHAIN - 1
      ? `a${index}='${"(".repeat(PARENTHESES)}1${")".repeat(PARENTHESES)}'`
      : `a${index}=a${index + 1}`,
  ).join("; ");
  const word = `${"${x:-".repeat(braces)}$((a0))${"}".repeat(braces)}`;
  return `${chain}; f(){ if [ $1 -lt ${calls} ]; then echo "$(f $(($1+1)))"; else echo ${word}; fi; }; f 0`;
}

/** A script that runs itself through `bash -c`, two levels each, down to the same word. */
function nestedShells(shells: number, braces: number): string {
  const word = `${"${x:-".repeat(braces)}reached${"}".repeat(braces)}`;
  return `export S='if [ $1 -lt ${shells} ]; then bash -c "$S" _ $(($1+1)); else echo ${word}; fi'; bash -c "$S" _ 1`;
}

const CALLS = NESTING_MAX / 4 - 1;
const BRACES = NESTING_MAX - 4;

const WITNESSES: readonly Witness[] = [
  {
    label: "recursion with the deepest word at the innermost level",
    atCap: composite(CALLS, BRACES),
    pastCap: composite(CALLS + 1, BRACES),
    stdout: "1\n",
  },
  {
    // An invocation chain costs the most stack per level.
    label: "a chain of invocations",
    atCap: `${"env ".repeat(NESTING_MAX - 1)}echo reached`,
    pastCap: `${"env ".repeat(NESTING_MAX + 1)}echo reached`,
    stdout: "reached\n",
  },
  {
    label: "nested shells that each parse the deepest word",
    atCap: nestedShells(NESTING_MAX / 2, BRACES),
    pastCap: nestedShells(NESTING_MAX / 2 + 1, BRACES),
    stdout: "reached\n",
  },
];

async function onNode(script: string): Promise<unknown> {
  const fs = createFilesystem(new TestDatabase(), { now: () => 0 });
  return createShell({ fs, cwd: "/" }).run(script);
}

function expectWitness(witness: Witness, atCap: unknown, pastCap: unknown): void {
  expect(atCap).toMatchObject({ stdout: witness.stdout, stderr: "", exitCode: 0 });
  expect(pastCap).toMatchObject({ exitCode: 2, stderr: expect.stringMatching(/nest/) });
}

describe("the stack holds every cap at once under Node", () => {
  it.each(WITNESSES)("$label", async (witness) => {
    expectWitness(witness, await onNode(witness.atCap), await onNode(witness.pastCap));
  });
});

describe("the stack holds every cap at once under workerd", () => {
  let directory = "";
  let server: Awaited<ReturnType<typeof startWorkerdServer>> | undefined;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "kompjutr-shell-stack-"));
    server = await startWorkerdServer(directory, {
      entry: "tests/helpers/shell-stack-worker.ts",
      exportName: "ShellStack",
    });
  });

  afterAll(async () => {
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  });

  async function onWorkerd(script: string): Promise<unknown> {
    if (server === undefined) throw new Error("workerd did not start");
    const response = await fetch(server.url, { method: "POST", body: script });
    expect(response.status).toBe(200);
    const outcome: unknown = await response.json();
    return outcome;
  }

  it.each(WITNESSES)("$label", async (witness) => {
    expectWitness(witness, await onWorkerd(witness.atCap), await onWorkerd(witness.pastCap));
  });
});
