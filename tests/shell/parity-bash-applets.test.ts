// Applets and flags the conformance suites (tests/conformance) and agent calls
// asked for, each compared with the real tools through Bash: invoked commands
// with stdin and their own diagnostics, `timeout`, grep pattern files,
// all-but-last head, byte tail, `wc -L`, uniq fields, `test -a/-o`, `cd -`,
// `md5sum`, and `/dev/null` as a file operand.

import { describe, expect, it } from "vitest";

import { createFilesystem } from "../../packages/do/src/fs/filesystem.js";
import { createShell } from "../../packages/do/src/shell/index.js";
import { TestDatabase } from "../helpers/db.js";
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
    "timeout 0.2 find . -name a1.txt -exec sleep 1 ';' -exec touch late ';'; echo $?; sleep 1.2; test -e late; echo $?",
    "echo a1.txt | timeout 0.2 xargs -I{} find . -name {} -exec sleep 1 ';' -exec touch late ';'; echo $?; sleep 1.2; test -e late; echo $?",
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
    "head -n1 - < n.txt",
    "head -n1 a1.txt - < b.txt",
    "head -c1 - a1.txt < b.txt",
    "head -n -1 - < n.txt",
    "tail -n1 - < n.txt",
    "tail -n1 a1.txt b.txt",
    "tail -c2 a1.txt - < b.txt",
    "tail -n +5 n.txt nope a1.txt; echo $?",
    "seq 3 | tail -n +2 -",
    "tail d a1.txt; echo $?",
    "tail -n1 d; echo $?",
    "tail -q -n1 a1.txt b.txt",
    "tail -v -n1 b.txt",
    "tail -n -2 n.txt",
    "tail -c -2 n.txt",
    "tail -n-1 n.txt",
    "tail -qv a1.txt b.txt",
    "tail -vn1 n.txt",
    "tail -qc 2 a1.txt b.txt",
  ])("head and tail counts: %j", async (source) => {
    await compare(source);
  });

  it.each([
    "wc -L w.txt",
    "wc -lL w.txt n.txt",
    "printf 'ab\\nabcd\\n' | wc -L",
    "printf '\\xe2\\x9c\\x85\\n' | wc -L",
    "printf '\\xf0\\x9f\\x9a\\x80x\\n' | wc -L",
    "printf '\\xf0\\x9f\\x87\\xa8\\xf0\\x9f\\x87\\xbf\\n' | wc -L",
  ])("wc -L: %j", async (source) => {
    await compare(source);
  });

  it.each([
    "uniq -f1 u.txt",
    "uniq -f2 -c u.txt",
    "uniq -s2 u.txt",
    "uniq -w1 u.txt",
    "uniq -i -w1 u.txt",
    "uniq --skip-fields=1 --check-chars=1 u.txt",
    "uniq u.txt out && cat out",
    "uniq -c - out < u.txt && cat out",
    "uniq u.txt -",
    "uniq u.txt d; echo $?",
    "uniq u.txt nodir/x; echo $?",
    "uniq u.txt out extra; echo $?",
    "uniq nope; echo $?",
    "uniq nope out; echo $?; test -e out; echo $?",
    "printf '\\303\\211\\n\\303\\251\\n' | uniq -i",
    "printf 'A\\na\\n' | uniq -ic",
    "printf '\\303\\251a\\n\\303\\251b\\n' | uniq -s 2",
    "printf 'a\\303\\251\\na\\303\\250\\n' | uniq -w 2",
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

  it.each([
    "cd d && cd .. && cd - > o && ls",
    "cd - 2>/dev/null; echo $?",
    "cd d && env | grep -c '^OLDPWD='",
  ])("cd -: %j", async (source) => {
    await compare(source);
  });

  it.each([
    "md5sum a1.txt b.txt",
    "printf abc | md5sum",
    "md5sum - < a1.txt",
    "md5sum --tag b.txt",
  ])("md5sum: %j", async (source) => {
    await compare(source);
  });

  it.each([
    "cat /dev/null; echo $?",
    "cat a1.txt /dev/null b.txt",
    "wc -l /dev/null a1.txt",
    "head -1 /dev/null; tail -1 /dev/null; echo $?",
    "sort /dev/null a1.txt",
    "grep x a1.txt /dev/null",
    "grep -c x /dev/null; echo $?",
    "md5sum /dev/null",
    "cp /dev/null e && wc -c e",
    "diff a1.txt /dev/null; echo $?",
    "cut -c1 /dev/null; sed p /dev/null; awk 1 /dev/null; echo $?",
  ])("reads /dev/null as empty: %j", async (source) => {
    await compare(source);
  });

  it.each(["-e", "-f", "-d", "-s", "-L", "-h", "-r", "-w", "-x", "-b", "-c", "-p", "-S"])(
    "tests /dev/null as the character device: [ %s /dev/null ]",
    async (operator) => {
      await compare(`[ ${operator} /dev/null ]; echo $?`);
    },
  );

  it.each([
    "printf '1\\n2\\n' | xargs -P2 echo",
    "printf '1\\n2\\n' | xargs --max-procs=4 echo",
    "echo a | xargs -P 0 echo",
    "echo a | xargs -P x echo; echo $?",
  ])("xargs -P runs its commands one at a time: %j", async (source) => {
    await compare(source);
  });

  it.each([
    "stat -c '%n %s %F' a1.txt d/f",
    "stat -c%s b.txt",
    "stat --format='%n:%h' a1.txt",
    "stat --printf='%n\\t%s\\n' a1.txt b.txt",
    "stat -c 'x\\ty' a1.txt",
    "stat -c %F d /dev/null",
    "stat -c '%a %A' /dev/null",
    ": > e && stat -c %F e",
    "ln -s a1.txt l && stat -c '%N %F' l && stat -L -c '%n %F %s' l",
    "stat -c %n nope a1.txt; echo $?",
    "stat -c %n; echo $?",
    "stat --printf='\\101|\\x41|\\e|\\q\\n' a1.txt",
    "stat --printf='\\351|\\777|\\xe9|%n\\n' a1.txt | base64",
  ])("stat formats: %j", async (source) => {
    await compare(source);
  });

  it.each([
    "tac n.txt",
    "tac a1.txt b.txt",
    "printf 'a\\nb' | tac",
    "tac -s , <<< 'a,b,c'",
    "tac -b -s , <<< 'a,b,c'",
    "tac - < n.txt",
    "tac nope; echo $?",
    "printf 'xaaayaaz' | tac -s aa",
    "printf 'xaaayaaz' | tac -b -s aa",
    "seq 30000 | tac | md5sum",
  ])("tac: %j", async (source) => {
    await compare(source);
  });

  it.each([
    "paste a1.txt b.txt",
    "paste n.txt p.txt",
    "paste -d , n.txt p.txt",
    "paste -d ',;' n.txt p.txt a1.txt",
    "paste -s n.txt p.txt",
    "paste -s -d '\\t\\n' n.txt",
    "seq 4 | paste - -",
    "paste -d '' a1.txt b.txt",
    "paste a1.txt nope; echo $?",
    "paste -d '\\' a1.txt b.txt; echo $?",
    "paste -d 'a\\' a1.txt b.txt; echo $?",
  ])("paste: %j", async (source) => {
    await compare(source);
  });

  it.each([
    "cmp a1.txt a1.txt; echo $?",
    "cmp a1.txt b.txt; echo $?",
    "cmp -s a1.txt b.txt; echo $?",
    "cmp -b a1.txt b.txt",
    "cmp n.txt p.txt; echo $?",
    "printf '1\\n2\\n' > q && cmp n.txt q; echo $?",
    "printf '1\\n2' > q && cmp q n.txt; echo $?",
    ": > e && cmp e a1.txt; echo $?",
    "cmp -n 1 n.txt p.txt; echo $?",
    "cmp a1.txt - < a1.txt; echo $?",
    "cmp nope a1.txt; echo $?",
    "cmp d a1.txt; echo $?",
    "cmp; echo $?",
    "echo x | cmp - -; echo $?",
    "cmp a1.txt ./a1.txt; echo $?",
  ])("cmp: %j", async (source) => {
    await compare(source);
  });

  it.each([
    "printenv LC_ALL TZ",
    "printenv -0 TZ LC_ALL | tr '\\0' X",
    "printenv TZ nope; echo $?",
    "uname",
    "uname -s",
    "uname -o",
    "uname -so",
  ])("printenv and uname: %j", async (source) => {
    await compare(source);
  });

  it.each([
    "cp a1.txt /nodir/x 2>/dev/null; echo $?; ls /nodir 2>/dev/null; echo $?",
    "cp a1.txt a1.txt/x 2>/dev/null; echo $?",
  ])("cp never creates the destination's directory: %j", async (source) => {
    await compare(source);
  });
});

// The host oracle cannot answer these: under a test runner Bash's stderr is a
// socket, and opening /dev/stderr on one fails. They are pinned to the
// descriptor duplications they mean, and writing /dev/null as an operand stays loud.
describe("device paths the filesystem does not hold", () => {
  async function run(source: string) {
    const fs = createFilesystem(new TestDatabase(), { now: () => 0 });
    fs.writeFile("/f", new TextEncoder().encode("x\n"));
    return createShell({ fs, cwd: "/" }).run(source);
  }

  it.each([
    ["echo e > /dev/stderr", "echo e >&2"],
    ["echo e >> /dev/stderr", "echo e >&2"],
    ["echo o 2>/dev/stdout", "echo o 2>&1"],
    ["{ echo o; echo e > /dev/stderr; } 2>&1 | wc -l", "{ echo o; echo e >&2; } 2>&1 | wc -l"],
    ["echo e 2>/dev/null > /dev/stderr", "echo e 2>/dev/null >&2"],
    ["echo x | cat < /dev/stdin", "echo x | cat"],
  ])("%j is %j", async (device, descriptor) => {
    const [ours, meant] = [await run(device), await run(descriptor)];
    expect([ours.stdout, ours.stderr, ours.exitCode]).toEqual([
      meant.stdout,
      meant.stderr,
      meant.exitCode,
    ]);
  });

  it.each([
    [
      "command exit 3",
      "command: running exit through command is not supported; run exit directly\n",
    ],
    ["uniq /f /f", "uniq: OUTPUT '/f' is the INPUT; refusing to empty it\n"],
    ["cmp -n 1K /f /f", "cmp: a --bytes multiplier suffix is not supported\n"],
  ])("refuses %j", async (source, stderr) => {
    const result = await run(`${source}; cat /f`);
    expect([result.stdout, result.stderr]).toEqual(["x\n", stderr]);
  });

  it.each(["tee /dev/null < /f", "cp /f /dev/null", "sort -o /dev/null /f", "touch /dev/null"])(
    "refuses to write /dev/null as an operand: %j",
    async (source) => {
      const result = await run(`${source}; ls /dev`);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).not.toBe("");
    },
  );
});
