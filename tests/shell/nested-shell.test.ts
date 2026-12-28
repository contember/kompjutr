// Local pins for `bash -c` and `sh -c`: the refusals, the run's budgets, and
// `timeout`. Behaviour inside them is compared with Bash in
// parity-bash-nested.test.ts.

import { describe, expect, it } from "vitest";

import { createFilesystem } from "../../packages/do/src/fs/filesystem.js";
import { ITERATION_MAX } from "../../packages/do/src/shell/exec/arguments.js";
import {
  type Command,
  createShell,
  DEFAULT_LIMITS,
  type Limits,
  type Shell,
} from "../../packages/do/src/shell/index.js";
import { NESTING_MAX } from "../../packages/do/src/shell/parse/nesting.js";
import { TestDatabase } from "../helpers/db.js";

const BUDGET = `exceeded the run's limit of ${ITERATION_MAX} loop iterations and function calls`;
const NESTING = `kompjutr: exceeded the ${NESTING_MAX}-level nesting limit\n`;

function fixture(limits: Partial<Limits> = {}, commands?: ReadonlyMap<string, Command>): Shell {
  const fs = createFilesystem(new TestDatabase(), { now: () => 0 });
  fs.writeFiles([
    { path: "/repo/s.sh", bytes: new TextEncoder().encode('echo "script $1"\n') },
    { path: "/repo/lines.txt", bytes: new TextEncoder().encode("a\nb\n") },
  ]);
  return createShell({ fs, cwd: "/repo", limits: { ...DEFAULT_LIMITS, ...limits }, commands });
}

describe("sh is the same shell under another name", () => {
  it.each([
    ["sh -c 'echo $1 $#' _ a b", "a 2\n", "", 0],
    ["sh -ec 'false; echo no'", "", "", 1],
    ["sh -c nope", "", "sh: line 1: nope: command not found\n", 127],
  ])("%j", async (source, stdout, stderr, exitCode) => {
    expect(await fixture().run(source)).toMatchObject({ stdout, stderr, exitCode });
  });
});

describe("what a nested shell does not run is refused by name", () => {
  it.each([
    [
      "bash s.sh a",
      'bash: running a script file is not supported; use bash -c "$(cat FILE)" FILE [ARG]...\n',
    ],
    [
      "sh ./s.sh",
      'sh: running a script file is not supported; use sh -c "$(cat FILE)" FILE [ARG]...\n',
    ],
    [
      "echo 'echo a' | bash",
      "bash: reading a script from standard input is not supported; use bash -c SCRIPT\n",
    ],
    ["bash -s a < s.sh", "bash: -s is not supported\n"],
    ["bash -n s.sh", "bash: -n is not supported\n"],
    ["bash -c --norc 'echo a'", "bash: --norc is not supported\n"],
    ["bash -c 'if' label", "label: syntax error: unexpected end of input\n"],
    ["bash -xc 'echo a'", "bash: -x is not supported\n"],
    ["bash --version", "bash: --version is not supported\n"],
    ["bash -o noglob -c 'echo a'", "bash: -o noglob is not supported\n"],
    ["bash -o nosuch -c 'echo a'", "bash: nosuch: invalid option name\n"],
    ["bash -c 'echo a; echo $0'", "bash: parameter expansion for $0 is not supported\n"],
  ])("%j", async (source, stderr) => {
    expect(await fixture().run(`${source}; echo $?`)).toMatchObject({ stdout: "2\n", stderr });
  });

  it("the form the refusal names runs the file", async () => {
    expect(await fixture().run('bash -c "$(cat s.sh)" s.sh arg')).toMatchObject({
      stdout: "script arg\n",
      stderr: "",
      exitCode: 0,
    });
  });

  it("a refusal known only during the run ends the nested shell, not its caller", async () => {
    const run = await fixture().run("bash -c 'echo a; echo ~/x; echo no'; echo $?");
    expect(run).toMatchObject({
      stdout: "a\n2\n",
      stderr: "bash: tilde expansion needs HOME in the run env\n",
      exitCode: 0,
    });
  });
});

describe("a nested shell stays inside the run's bounds", () => {
  it("shares the iteration budget and pays for its start", async () => {
    const half = ITERATION_MAX / 2;
    const source = (passes: number) =>
      `bash -c 'for i in {1..${half}}; do :; done'; for i in {1..${passes}}; do :; done; echo done`;
    expect(await fixture().run(source(half - 1))).toMatchObject({ stdout: "done\n", exitCode: 0 });
    expect(await fixture().run(source(half))).toMatchObject({
      stdout: "",
      stderr: `kompjutr: for: ${BUDGET}\n`,
      exitCode: 2,
    });
  });

  it("names itself when its start is what exceeds the budget", async () => {
    const source = `for i in {1..${ITERATION_MAX}}; do :; done; sh -c 'echo no'; echo no`;
    expect(await fixture().run(source)).toMatchObject({
      stdout: "",
      stderr: `kompjutr: sh: ${BUDGET}\n`,
      exitCode: 2,
    });
  });

  it.each([
    `export S='bash -c "$S"'; bash -c "$S"; echo no`,
    `export S='echo $(sh -c "$S")'; sh -c "$S"; echo no`,
    `export S='env bash -c "$S"'; bash -c "$S"; echo no`,
  ])("stops a script that runs itself: %j", async (source) => {
    expect(await fixture().run(source)).toMatchObject({ stdout: "", stderr: NESTING, exitCode: 2 });
  });

  it("counts operations and variables against the run's limits", async () => {
    const reads = await fixture({ maxOperations: 5 }).run(
      "bash -c 'for i in 1 2 3 4 5 6; do cat lines.txt; done > /dev/null'; echo no",
    );
    expect(reads).toMatchObject({ stdout: "", exitCode: 2 });
    const held = await fixture({ maxRetainedBytes: 4_000 }).run(
      "bash -c 'x=abcdefgh; while :; do x=$x$x; done'; echo no",
    );
    expect(held).toMatchObject({ stdout: "", exitCode: 2 });
    expect(held.stderr).toMatch(/retained-memory limit/);
  });

  it("releases everything it held", async () => {
    const shell = fixture({ maxRetainedBytes: 20_000 });
    const big = "z".repeat(1_000);
    const source = `for i in {1..50}; do bash -c 'x=${big}; read y; echo $x$y' _ < lines.txt; done > /dev/null; echo ok`;
    expect(await shell.run(source)).toMatchObject({ stdout: "ok\n", stderr: "", exitCode: 0 });
  });

  it("marks the result truncated when its output is", async () => {
    const run = await fixture({ maxOutputBytes: 10 }).run("bash -c 'echo 1234567890123'");
    expect(run).toMatchObject({ stdout: "1234567890", truncated: true });
  });
});

describe("timeout stops a nested shell", () => {
  it("at the deadline, and nothing after it runs", async () => {
    const shell = fixture();
    const run = await shell.run(
      "timeout 0.3 bash -c 'echo a; while :; do sleep 0.02; echo b > late.txt; done'; echo $?; rm -f late.txt",
    );
    expect(run).toMatchObject({ stdout: "a\n124\n", stderr: "", exitCode: 0 });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(await shell.run("ls")).toMatchObject({ stdout: "lines.txt\ns.sh\n" });
  });

  it("when it never waits", async () => {
    const run = await fixture().run(
      "timeout 0.01 bash -c 'for i in {1..9000}; do cat lines.txt > /dev/null; done; echo late > late.txt'; echo $?; ls",
    );
    expect(run).toMatchObject({ stdout: "124\nlines.txt\ns.sh\n", stderr: "" });
  });

  it.each([
    "for i in {1..55}; do bash -c 'for j in {1..55}; do cat lines.txt > /dev/null; done'; done",
    "for i in {1..3000}; do echo $i; done | xargs -n1 bash -c 'cat lines.txt > /dev/null' _",
  ])("when many short ones never wait: %j", async (script) => {
    const run = await fixture().run(
      `export S="${script}"; timeout 0.01 bash -c "$S; echo late > late.txt"; echo $?; ls`,
    );
    expect(run).toMatchObject({ stdout: "124\nlines.txt\ns.sh\n", stderr: "" });
  });

  it.each([
    `export S='bash -c "$S"'; timeout 30 bash -c "$S" | true`,
    `export S='bash -c "$S"'; timeout 30 bash -c "$S"`,
    `for i in {1..${ITERATION_MAX}}; do :; done; timeout 30 bash -c 'echo no'`,
  ])("and leaves no timer behind when the run fails: %j", async (source) => {
    const timers = () => process.getActiveResourcesInfo().filter((name) => name === "Timeout");
    const before = timers().length;
    expect((await fixture().run(source)).exitCode).toBe(2);
    expect(timers()).toHaveLength(before);
  });

  it("nor when a command that never waits fails the run", async () => {
    const timers = () => process.getActiveResourcesInfo().filter((name) => name === "Timeout");
    const before = timers().length;
    const run = await fixture({ maxOperations: 1 }).run("timeout 30 cat lines.txt s.sh lines.txt");
    expect(run.exitCode).toBe(2);
    expect(timers()).toHaveLength(before);
  });

  it("but not for a limit longer than a timer takes", async () => {
    const run = await fixture().run("timeout 30d bash -c 'sleep 0.05; echo a'");
    expect(run).toMatchObject({ stdout: "a\n", exitCode: 0 });
  });

  it("without charging the rest of a loop to the run", async () => {
    const run = await fixture().run(
      `timeout 0.05 bash -c 'while :; do sleep 0.02; done'; for i in {1..${ITERATION_MAX - 100}}; do :; done; echo done`,
    );
    expect(run).toMatchObject({ stdout: "done\n", exitCode: 0 });
  });

  it("when nobody reads its output", async () => {
    const run = await fixture().run("timeout 0.05 bash -c 'sleep 5; echo a > late.txt' | true; ls");
    expect(run).toMatchObject({ stdout: "lines.txt\ns.sh\n", exitCode: 0 });
  });
});

it("a consumer's bash replaces this one", async () => {
  const bash: Command = (context) => ({
    stdout: [new TextEncoder().encode(`theirs ${context.argv.join(" ")}\n`)].values(),
    status: () => 0,
  });
  const run = await fixture({}, new Map([["bash", bash]])).run("bash s.sh; sh -c 'bash -x'");
  expect(run).toMatchObject({ stdout: "theirs s.sh\ntheirs -x\n", exitCode: 0 });
});
