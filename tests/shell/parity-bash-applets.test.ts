// Applets and flags the conformance suites (tests/conformance) and agent calls
// asked for, each compared with the real tools through Bash: invoked commands
// with stdin and their own diagnostics, `timeout`, grep pattern files,
// all-but-last head, byte tail, `wc -L`, uniq fields, `test -a/-o`, `cd -`,
// and `md5sum`.

import { describe, expect, it } from "vitest";

import {
  agreeWithBash,
  compareWithBash,
  REAL_BASH,
  type ShellTree,
} from "../helpers/shell-parity.js";

const TREE: ShellTree = {
  "a1.txt": "x\n",
  "b.txt": "y\n",
  "d/f": "f\n",
  "n.txt": "1\n2\n3\n4\n5\n6\n",
  "u.txt": "a x 1\nb x 1\nc y 2\nC y 2\n",
  "w.txt": "ab\nabcd\n\tz\n",
  "p.txt": "x\ny\n",
};

describe("the applet parity suite has something to compare against", () => {
  it("found GNU bash", () => {
    expect(REAL_BASH).toBe(true);
  });
});

describe.skipIf(!REAL_BASH)("applets match the real tools", () => {
  async function compare(source: string): Promise<void> {
    agreeWithBash(await compareWithBash(source, { tree: TREE }));
  }

  it.each([
    "find . -name b.txt -exec cat missing ';'",
    "echo missing | xargs cat; echo $?",
    "env cat missing; echo $?",
    "echo hi | env base64",
    "echo hi | command base64",
    "command nope; echo $?",
  ])("runs an invoked command with stdin and its own name: %j", async (source) => {
    await compare(source);
  });

  it.each([
    "timeout 5 echo hi",
    "timeout; echo $?",
    "timeout 5; echo $?",
    "timeout x echo; echo $?",
    "timeout 5x echo; echo $?",
    "timeout 5 nope; echo $?",
    "timeout -s 99 5 echo; echo $?",
    "timeout -k x 5 echo; echo $?",
    "timeout -s KILL -k 1 5 echo a",
    "timeout --signal=sigint --foreground 5 -v echo b",
    "timeout -- 0.5m echo c",
    "timeout 0 echo d",
    "echo hi | timeout 5 base64",
    "timeout 5 cat missing; echo $?",
    "timeout 5 false; echo $?",
    "seq 1000 | timeout 5 head -2",
    "timeout -v 1 sleep 3; echo $?",
    "timeout -s TERM --preserve-status 1 sleep 3; echo $?",
  ])("timeout: %j", async (source) => {
    await compare(source);
  });

  it.each([
    "printf 'y\\n' | grep -f - a1.txt b.txt",
    "printf 'x\\ny\\n' > pats && grep -f pats a1.txt b.txt",
    "printf 'x\\n' > pats && grep -e y -f pats a1.txt b.txt",
    ": > pats && grep -f pats a1.txt; echo $?",
    ": > pats && grep -v -f pats a1.txt",
    "grep -f nope a1.txt; echo $?",
    "egrep 'x|y' a1.txt b.txt",
    "fgrep -c . a1.txt; echo $?",
  ])("grep pattern files, egrep, fgrep: %j", async (source) => {
    await compare(source);
  });

  it.each([
    "head -n -2 n.txt",
    "head -n -0 n.txt",
    "head -n -9 n.txt; echo $?",
    "head -c -3 n.txt",
    "seq 5 | head -n -2",
    "tail -c 3 n.txt",
    "tail -c +9 n.txt",
    "tail -c3 n.txt",
    "tail --bytes=4 n.txt",
    "printf 'a\\nb' | tail -n 1",
    "printf 'abcdef' | tail -c 3",
  ])("head and tail counts: %j", async (source) => {
    await compare(source);
  });

  it.each(["wc -L w.txt", "wc -lL w.txt n.txt", "printf 'ab\\nabcd\\n' | wc -L"])(
    "wc -L: %j",
    async (source) => {
      await compare(source);
    },
  );

  it.each([
    "uniq -f1 u.txt",
    "uniq -f2 -c u.txt",
    "uniq -s2 u.txt",
    "uniq -w1 u.txt",
    "uniq -i -w1 u.txt",
    "uniq --skip-fields=1 --check-chars=1 u.txt",
  ])("uniq fields and characters: %j", async (source) => {
    await compare(source);
  });

  it.each([
    "test a = a -a b = b; echo $?",
    "test a = b -o b = b; echo $?",
    "test a = b -a b = b -o c = c; echo $?",
    "test ! a = b -a b = b; echo $?",
    "test '(' a = b ')' -o b = b; echo $?",
    "[ -n x -a -z '' ]; echo $?",
  ])("test -a and -o: %j", async (source) => {
    await compare(source);
  });

  it.each(["cd d && cd .. && cd - > o && ls", "cd - 2>/dev/null; echo $?"])(
    "cd -: %j",
    async (source) => {
      await compare(source);
    },
  );

  it.each([
    "md5sum a1.txt b.txt",
    "printf abc | md5sum",
    "md5sum - < a1.txt",
    "md5sum --tag b.txt",
  ])("md5sum: %j", async (source) => {
    await compare(source);
  });
});
