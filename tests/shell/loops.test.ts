// Local pins for the bounds on `while`, `until`, function calls, and `read`
// (ADR-0027): a runaway loop and runaway recursion fail the run with exit 2,
// work exactly at the budget still runs, and a `read` record is retained
// memory. Behaviour inside the bounds is compared with Bash in the
// parity-bash-{while,functions,read} suites.

import { describe, expect, it } from "vitest";

import { createFilesystem } from "../../packages/do/src/fs/filesystem.js";
import { ITERATION_MAX } from "../../packages/do/src/shell/exec/arguments.js";
import { createShell, DEFAULT_LIMITS, type Shell } from "../../packages/do/src/shell/index.js";
import { NESTING_MAX } from "../../packages/do/src/shell/parse/nesting.js";
import { TestDatabase } from "../helpers/db.js";

const ENCODER = new TextEncoder();
const BUDGET = `exceeded the run's limit of ${ITERATION_MAX} loop iterations and function calls`;
const NESTING = `kompjutr: exceeded the ${NESTING_MAX}-level nesting limit\n`;

function fixture(maxRetainedBytes = DEFAULT_LIMITS.maxRetainedBytes): Shell {
  const fs = createFilesystem(new TestDatabase(), { now: () => 0 });
  fs.writeFiles([
    { path: "/repo/lines.txt", bytes: ENCODER.encode("l1\nl2\nl3\n") },
    { path: "/repo/long.txt", bytes: ENCODER.encode("x".repeat(4_000)) },
    // Escaped delimiters at the 64 KiB edge of the record's byte blocks.
    { path: "/repo/edge1.txt", bytes: ENCODER.encode(`${"a".repeat(65_535)}\\ b c\n`) },
    { path: "/repo/edge2.txt", bytes: ENCODER.encode(`${"é".repeat(32_767)}a\\ b c\n`) },
    { path: "/repo/edge3.txt", bytes: ENCODER.encode(`${"a".repeat(65_536)}\\\tb\tc\n`) },
  ]);
  return createShell({ fs, cwd: "/repo", limits: { ...DEFAULT_LIMITS, maxRetainedBytes } });
}

describe("a runaway loop fails the run at the iteration budget", () => {
  it.each([
    ["while true; do :; done; echo unreachable", "while"],
    ["until false; do :; done; echo unreachable", "until"],
    ["while continue; do :; done; echo unreachable", "while"],
    ["while :; do continue; done; echo unreachable", "while"],
    ["echo $(while :; do :; done); echo unreachable", "while"],
    ["while :; do :; done | cat; echo unreachable", "while"],
  ])("stops %j", async (source, construct) => {
    expect(await fixture().run(source)).toMatchObject({
      stdout: "",
      stderr: `kompjutr: ${construct}: ${BUDGET}\n`,
      exitCode: 2,
    });
  });

  it("runs a loop of exactly the budget's passes and fails one more", async () => {
    const loop = (passes: number) =>
      `i=0; while [ $i -lt ${passes} ]; do i=$((i+1)); done; echo $i`;
    expect(await fixture().run(loop(ITERATION_MAX))).toMatchObject({
      stdout: `${ITERATION_MAX}\n`,
      exitCode: 0,
    });
    expect((await fixture().run(loop(ITERATION_MAX + 1))).exitCode).toBe(2);
  });

  it("charges a pass and a call alike against one budget", async () => {
    const half = ITERATION_MAX / 2;
    const loop = (passes: number) => `f(){ :; }; for i in {1..${passes}}; do f; done; echo done`;
    expect(await fixture().run(loop(half))).toMatchObject({ stdout: "done\n", exitCode: 0 });
    expect(await fixture().run(loop(half + 1))).toMatchObject({
      stdout: "",
      stderr: `kompjutr: for: ${BUDGET}\n`,
      exitCode: 2,
    });
  });
});

describe("runaway recursion fails the run", () => {
  it.each([
    "f(){ f; }; f; echo unreachable",
    "f(){ g; }; g(){ f; }; f; echo unreachable",
    "f(){ echo $(f); }; f; echo unreachable",
    "f(){ f | cat; }; f; echo unreachable",
    "f(){ ( f ); }; f; echo unreachable",
    // The call is charged before the definition's redirection expands.
    "f() { :; } > $(f); f; echo unreachable",
    `${"env ".repeat(NESTING_MAX + 1)}true; echo unreachable`,
  ])("at the nesting cap: %j", async (source) => {
    expect(await fixture().run(source)).toMatchObject({
      stdout: "",
      stderr: NESTING,
      exitCode: 2,
    });
  });

  it("returns from recursion that stays under the cap", async () => {
    const run = await fixture().run(
      'f(){ if [ "$1" -gt 0 ]; then f $(($1-1)); else echo bottom; fi; }; f 20; echo $?',
    );
    expect(run).toMatchObject({ stdout: "bottom\n0\n", stderr: "", exitCode: 0 });
  });

  it("stops shallow fan-out at the iteration budget", async () => {
    // Fourteen levels of two calls each: 16,383 calls, never deeper than 28.
    const names = "abcdefghijklmn";
    const definitions = [...names]
      .map((name, index) => {
        const next = names[index + 1];
        return next === undefined ? `${name}(){ :; }` : `${name}(){ ${next}; ${next}; }`;
      })
      .join("; ");
    expect(await fixture().run(`${definitions}; a; echo unreachable`)).toMatchObject({
      stdout: "",
      stderr: `kompjutr: n: ${BUDGET}\n`,
      exitCode: 2,
    });
  });
});

describe("read holds one record", () => {
  // Expectations from Bash 5.2 under LC_ALL=C.UTF-8; the parity harness pins LC_ALL=C.
  it.each([
    ['printf "h\\xc3\\xa9x" | { read -n 2 x; echo $? "[$x]"; cat; echo; }', "0 [hé]\nx\n"],
    [
      '{ printf "h\\xc3"; printf "\\xa9x"; } | { read -n 2 x; echo $? "[$x]"; cat; echo; }',
      "0 [hé]\nx\n",
    ],
    ['printf "h\\xc3\\xa9" | { read -n 2 x; echo $? "[$x]"; }', "0 [hé]\n"],
    // Input ending inside the counted character still completes the count.
    ['printf "ab\\xc3" | { read -n 3 x; echo $?; }', "0\n"],
    // An escaped first byte still starts the character it belongs to.
    [`printf 'a\\\\\\xc3\\xa9b' | { read -n 2 x; echo $? "[$x]"; cat; echo; }`, "0 [aé]\nb\n"],
    // A U+FEFF after an escape is kept, and later escapes still protect.
    [
      String.raw`printf "\303\251\\\\ \357\273\277\\\\ z w\n" | { read a b; echo "[$a][$b]"; }`,
      "[é \uFEFF z][w]\n",
    ],
    [`read a b < edge1.txt; echo \${#a} "[$b]"`, "65537 [c]\n"],
    [`read a b < edge2.txt; echo \${#a} "[$b]"`, "32770 [c]\n"],
    [`read a b < edge3.txt; echo \${#a} "[$b]"`, "65538 [c]\n"],
  ])("counts characters in a UTF-8 locale: %s", async (source, stdout) => {
    const run = await fixture().run(source, { env: { LC_ALL: "C.UTF-8" } });
    expect(run).toMatchObject({ stdout, stderr: "", exitCode: 0 });
  });

  it("fails rather than truncates a record past the retained budget", async () => {
    const run = await fixture(3_000).run("read -r x < long.txt; echo unreachable");
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("read record");
    expect(run.stderr).toContain("3000-byte retained-memory limit");
    expect(run.exitCode).toBe(2);
  });

  it("reserves a growing record once, and its last chunk too", async () => {
    // 10,000 bytes in 5-byte chunks fit 15,000; counted twice while growing, they would not.
    const chunked = await fixture(15_000).run(
      `i=0; while [ $i -lt 2000 ]; do printf xxxxx; i=$((i+1)); done | { read x; echo \${#x}; }`,
    );
    expect(chunked).toMatchObject({ stdout: "10000\n", stderr: "", exitCode: 0 });
    // Caller stdin arrives as one chunk; its record is reserved on top of it.
    const whole = await fixture(3_000).run("read -r x; echo unreachable", {
      stdin: "y".repeat(2_000),
    });
    expect(whole.stderr).toContain("read record");
    expect(whole.exitCode).toBe(2);
  });

  it("reads a long input record by record within a small budget", async () => {
    const run = await fixture(3_000).run(
      'for i in {1..500}; do echo "line $i"; done | while read -r l; do n=$l; done; echo end',
    );
    expect(run).toMatchObject({ stdout: "end\n", stderr: "", exitCode: 0 });
  });

  it("returns the unread rest to a file and to a pipe", async () => {
    expect(await fixture().run("{ read a; cat; } < lines.txt; echo $a")).toMatchObject({
      stdout: "l2\nl3\nl1\n",
      exitCode: 0,
    });
    expect(
      await fixture().run("cat lines.txt | { read a; read b; cat; echo $a$b; }"),
    ).toMatchObject({ stdout: "l3\nl1l2\n", exitCode: 0 });
  });
});

describe("functions stay outside what this shell can show", () => {
  it.each([
    ["f(){ :; }; type f", "type for the function f is not supported: bash prints its source"],
    [
      "f(){ :; }; command -V f",
      "command -V for the function f is not supported: bash prints its source",
    ],
  ])("refuses %j", async (source, message) => {
    const run = await fixture().run(source);
    expect(run.stderr).toContain(message);
    expect(run.exitCode).not.toBe(0);
  });

  it.each([
    ["f(){ :; }; x=1 f", "assignments before a function call are not supported"],
    ["f(){ local -r x; }; f", "local"],
  ])("refuses %j", async (source, message) => {
    const run = await fixture().run(source);
    expect(run.stderr).toContain(message);
    expect(run.exitCode).not.toBe(0);
  });
});

describe("a failed read does not pass for the end of the input", () => {
  // `&& rm copy` after such a loop would delete what was never read.
  it("rejects the run when the input file has moved away", async () => {
    const source =
      "{ mv lines.txt copy; while read l; do echo $l >> out; done; } < lines.txt && rm copy";
    const shell = fixture();
    await expect(shell.run(source)).rejects.toThrow("ENOENT");
    expect((await shell.run("cat copy")).stdout).toBe("l1\nl2\nl3\n");
  });
});
