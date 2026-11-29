// Defects the BusyBox and Oils conformance suites (tests/conformance) found in
// commands the shell already admits, each compared with the real tools through
// Bash: bracket globs, grep's newline-separated patterns, `-` as stdin, `cp`
// over a directory operand, sed ranges, BRE anchors, and `a\` text.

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
  "C-D": "c\n",
  "d/f": "f\n",
  "n.txt": "1\n2\n3\n4\n5\n6\n",
  "p.txt": "/usr/lib\n",
};

describe("the suite-gap parity suite has something to compare against", () => {
  it("found GNU bash", () => {
    expect(REAL_BASH).toBe(true);
  });
});

describe.skipIf(!REAL_BASH)("suite gaps match the real tools", () => {
  async function compare(source: string): Promise<void> {
    agreeWithBash(await compareWithBash(source, { tree: TREE }));
  }

  it.each([
    "echo [z-a]",
    "echo [z-a]*",
    "echo [!z-a]*",
    "echo *[[:digit:]]*",
    "echo [!a]*.txt",
    "echo [^a]*.txt",
    "echo [C\\-D]*",
    "echo d/[!x]",
    "find . -name '[!a]*.txt' | sort",
    "find . -name '*[[:digit:]]*'",
  ])("expands bracket globs: %j", async (source) => {
    await compare(source);
  });

  it.each([
    "mkdir 'q\\r' && touch 'q\\r/f' && cd 'q\\r' && echo *",
    "mkdir 'q\\r' && touch 'q\\r/f' && echo 'q\\r'/*",
    "mkdir 'q\\r' && touch 'q\\r/f' && find 'q\\r' -name f",
    "mkdir 'q[1]' q1 && touch 'q[1]/f' q1/g && cd 'q[1]' && echo * && echo ../q*/*",
    "mkdir 'q[1]' q1 && touch 'q[1]/f' q1/g && echo \"q[1]\"/* && find 'q[1]' -name f",
    "mkdir 'q*' && touch 'q*/f' && cd 'q*' && echo * && echo ../'q*'/*",
  ])("keeps metacharacters in a directory name literal: %j", async (source) => {
    await compare(source);
  });

  it.each(["\\.h*", "d/\\.*"])("counts a quoted leading dot in $x=%j as explicit", async (x) => {
    const tree = { ...TREE, ".hid": "", "d/.e": "" };
    agreeWithBash(await compareWithBash("echo $x", { tree, env: { x } }));
  });

  it.each([
    ["\\*", "rm $x; ls"],
    ["\\?", "echo $x"],
    ["\\[a]", "echo $x"],
    ["\\*x", "echo $x"],
    ["\\**", "echo $x"],
    ["a\\1*", "echo $x"],
    ["d\\/*", "echo $x"],
  ])("leaves $x=%j alone unless a metacharacter is unquoted: %j", async (x, source) => {
    const tree = { ...TREE, "*": "", "?": "", "[a]": "", "*x": "", a1x: "", "d/.h": "" };
    agreeWithBash(await compareWithBash(source, { tree, env: { x } }));
  });

  it.each([
    ["\\", "touch '\\z' zq && rm $x\"z\"* && ls"],
    ["\\", `touch '\\z' zq && echo $x\\z* \${x}z* $x'*' $x"?" "$x"*`],
    ["a\\", "echo $x"],
    ["[a", "touch a '[a]' '[a]q' aq && rm $x\"]\" && ls"],
    ["[a", "touch '[a]' '[a]q' aq && echo $x\"]\"*"],
    ["[a\\]q", "touch '[a]q' && echo $x"],
    ["[b", "echo $x"],
    ["\\", "touch 'z\\' zq && rm z*$x; ls"],
    ["*\\", "touch 'a\\' && echo $x"],
    ["*\\ z", "touch 'a\\' && echo $x"],
    ["[]\\a", "touch '[]a' && echo $x"],
  ])("keeps quoted text quoted next to $x=%j: %j", async (x, source) => {
    agreeWithBash(await compareWithBash(source, { tree: TREE, env: { x } }));
  });

  it.each([
    "grep \"$(printf 'x\\ny')\" a1.txt b.txt",
    "grep -e 'x\n' a1.txt n.txt",
    "printf 'q\\ny\\n' | grep -c y - b.txt",
    "printf 'y\\n' | grep y a1.txt - b.txt",
    "printf 'y\\n' | grep -l y - b.txt",
    "printf 'y\\n' | grep -cH y",
    "printf 'y\\n' | grep -q y - nofile; echo $?",
    "printf 'y\\n' | grep y - nofile; echo $?",
    "printf 'y\\n' | grep y b.txt - b.txt",
    "printf 'y\\n' | grep -c y b.txt - b.txt b.txt",
    "grep y - b.txt; echo $?",
  ])("reads grep patterns and stdin like GNU grep: %j", async (source) => {
    await compare(source);
  });

  it.each([
    "printf 'q\\n' | sed s/q/Q/ a1.txt - b.txt",
    "printf 'q\\nq\\n' | uniq -",
    "printf 'z\\na\\n' | sort - b.txt",
    "printf 'a woo\\nb woo' > i && printf 'c no\\nd woo' | sed -ne 's/woo/bang/p' i -",
    "printf 'one' > i && printf 'two' | sed -e '/one/a 111' -e '/two/i 222' -e p i -",
    "printf 'x' > i && sed -n '$p' i i nofile; echo $?",
  ])("reads `-` as stdin: %j", async (source) => {
    await compare(source);
  });

  it.each(["mkdir e; cp nope d a1.txt b.txt e; echo $?; ls e", "mkdir e; cp * e; echo $?; ls e"])(
    "copies past a directory operand: %j",
    async (source) => {
      await compare(source);
    },
  );

  it.each([
    "sed -n '1d;1,3p' n.txt",
    "sed -n '2d;2,1p' n.txt",
    "sed -n '1,2d;1,3p' n.txt",
    "sed -n '1,4d;1,3p' n.txt",
    "sed -n '1d;1,/3/p' n.txt",
    "sed -n '1d;1,+1p' n.txt",
    "sed -n '1,/3/p' n.txt",
  ])("starts a range past a deleted start line: %j", async (source) => {
    await compare(source);
  });

  it.each([
    "sed -n '3d;2,3p' n.txt",
    "sed -n '3d;/[24]/,3p' n.txt",
    "sed -n '3d;/[2456]/,3p' n.txt",
    "sed -n '3,4d;/[25]/,3p' n.txt",
    "sed -n '3d;2,+1p' n.txt",
  ])("ends a range past a deleted end line: %j", async (source) => {
    await compare(source);
  });

  it.each([
    "sed 's,\\(^/\\|\\)[^/][^/]*,>\\0<,g' p.txt",
    "sed 's/x\\|^\\//X/' p.txt",
    "sed 's/b\\($\\)/X/' p.txt",
    "grep -o '\\(^/u\\)' p.txt",
    "printf '*a\\n' | grep -o '^*a'",
    "printf '*a\\n' | grep -o '\\(*a\\)'",
    "printf 'a^b\\n' | sed 's/a^b/X/'",
  ])("anchors BRE `^` and `$` at a branch edge: %j", async (source) => {
    await compare(source);
  });

  it.each([
    "sed '1a\\foo\\tbar' b.txt",
    "sed '1a foo\\tbar' b.txt",
    "sed '1i\\a\\nb' b.txt",
    "sed '1c\\a\\\\b' b.txt",
    "sed '1a\\' b.txt",
    "sed '1a\\\\  lead' b.txt",
    "sed '1a\\\none\\\ntwo' b.txt",
    "sed '1i\\\n' b.txt",
    "sed '1a a\\x41b' b.txt",
    "sed '1a a\\x4g\\x7e' b.txt",
    "sed '1a a\\xzz' b.txt",
    "sed '1a a\\o101b\\o7' b.txt",
    "sed '1a a\\d65b\\d6x' b.txt",
    "sed '1a a\\d0656' b.txt",
    "sed '1a a\\cbz\\cB' b.txt",
    "sed '1a a\\c\\\\x' b.txt",
    "sed '1a .\\c\\d' b.txt; echo $?",
  ])("converts escapes in a, i, and c text: %j", async (source) => {
    await compare(source);
  });
});

describe("variables bash computes", () => {
  it.each([
    "echo $RANDOM",
    `echo "\${LINENO}"`,
    `echo \${#PPID}`,
    `echo \${SECONDS:-x}`,
    "echo $HISTCMD",
    "echo $BASH_SUBSHELL",
    "echo $BASH_COMMAND",
  ])("refuses %j instead of expanding it empty", async (source) => {
    const fs = createFilesystem(new TestDatabase(), { now: () => 0 });
    const shell = createShell({ fs, cwd: "/" });
    const run = await shell.run(source);
    expect(run.exitCode).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toMatch(/is not supported: bash computes it\n$/);
  });
});

describe("sed text escapes past ASCII", () => {
  it.each(["sed '1a a\\d200' /f", "sed '1a a\\xff' /f", "sed '1a a\\c' /f"])(
    "refuses %j instead of writing a byte UTF-8 cannot hold",
    async (source) => {
      const fs = createFilesystem(new TestDatabase(), { now: () => 0 });
      fs.writeFile("/f", new TextEncoder().encode("b\n"));
      const shell = createShell({ fs, cwd: "/" });
      const run = await shell.run(source);
      expect(run.exitCode).toBe(1);
      expect(run.stdout).toBe("");
      expect(run.stderr).toMatch(/is not supported\n$/);
    },
  );
});
