// Commands that read an operand through a symlink, against the host tools
// through Bash. A reader needs the size and type of the link's target; the
// link's own size is the length of the name it holds, which cuts the output
// without an error. The seed holds regular files only, so each script makes
// its own links.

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

const BIG = Array.from({ length: 40_000 }, (_, index) => `line ${index} of the big file\n`).join(
  "",
);

const TREE: ShellTree = {
  g: "one\ntwo\nthree\n",
  big: BIG,
  "prog.awk": "{ print NR, $0 }\n",
  "d/in": "inner two\n",
  "d/s/deep": "deep two\n",
};

const LINKS = [
  "ln -s g l",
  "ln -s l chain",
  "ln -s ../g d/up",
  "ln -s d ld",
  "ln -s big lbig",
  "ln -s prog.awk lprog",
  "ln -s nope dangling",
  "ln -s loop2 loop1",
  "ln -s loop1 loop2",
].join("; ");

async function agrees(source: string): Promise<void> {
  agreeWithBash(await compareWithBash(`${LINKS}; ${source}`, { tree: TREE }));
}

describe("the symlink read parity suite has something to compare against", () => {
  it("found GNU bash", () => {
    expect(REAL_BASH).toBe(true);
  });
});

/** Direct, through a chain, relative in another directory, and below a linked directory. */
const FILE_LINKS = ["l", "chain", "d/up", "ld/up"] as const;

const READERS = [
  (path: string) => `cat ${path} | head -1`,
  (path: string) => `cat ${path} | head -n 9`,
  (path: string) => `head ${path}`,
  (path: string) => `head -n 2 ${path}`,
  (path: string) => `head -c 60 ${path}`,
  (path: string) => `head -n -1 ${path}`,
  (path: string) => `head -c -2 ${path}`,
  (path: string) => `head g ${path}`,
  (path: string) => `tail ${path}`,
  (path: string) => `tail -n 1 ${path}`,
  (path: string) => `tail -n +2 ${path}`,
  (path: string) => `tail -c 60 ${path}`,
  (path: string) => `tail -c +3 ${path}`,
  (path: string) => `tail g ${path}`,
  (path: string) => `wc ${path}`,
  (path: string) => `wc -c ${path}`,
  (path: string) => `wc -lL g ${path}`,
  (path: string) => `awk '{ print NR, $0 }' ${path}`,
  (path: string) => `sed -n 2p g ${path}`,
  (path: string) => `grep -n two g ${path}`,
  (path: string) => `rg two ${path}`,
];

describe.skipIf(!REAL_BASH)("a symlink operand is read as its target", () => {
  it.each(FILE_LINKS.flatMap((path) => READERS.map((reader) => reader(path))))(
    "%s",
    async (source) => {
      await agrees(source);
    },
  );

  it.each([
    "awk -f lprog l",
    "cd ld; cat up | head -9; head up; tail up; wc up",
    "printf 'l\\nchain\\n' | xargs wc -c",
    "head -n 30000 lbig | wc",
    "head -c 900000 lbig | wc",
    "tail -n 30000 lbig | wc",
    "tail -c 900000 lbig | wc",
    "cat lbig | head -n 30000 | wc",
    "wc lbig",
    "awk 'END { print NR }' lbig",
    "sed -n '$p' lbig",
  ])("%s", async (source) => {
    await agrees(source);
  });
});

describe.skipIf(!REAL_BASH)("a symlink that names no file fails as the host tool does", () => {
  it.each(
    ["ld", "dangling", "loop1"].flatMap((path) => [
      `cat ${path} | head -1`,
      `head ${path}`,
      `head -c 5 ${path}`,
      `head -n -1 ${path}`,
      `head -n 0 ${path}`,
      `head g ${path} l`,
      `tail ${path}`,
      `tail -c +2 ${path}`,
      `tail -n 0 ${path}`,
      `tail g ${path} l`,
      `wc ${path}`,
      `wc g ${path} l`,
      `awk 1 ${path}`,
      `grep two ${path}`,
      `grep -n two g ${path} l`,
    ]),
  )("%s", async (source) => {
    await agrees(source);
  });

  // GNU sed's own error for a directory operand differs with or without a link.
  it.each(["sed p dangling l", "sed p loop1 l", "sed -i p dangling", "sed -i p loop1"])(
    "%s",
    async (source) => {
      await agrees(source);
    },
  );

  // A plain directory and a missing file take the same paths through head and cat.
  it.each([
    "head d",
    "head -c 0 d",
    "head g d l",
    "head nope g",
    "tail -n 0 g d nope",
    "tail -c 0 d",
    "cat d | head",
    "cat nope | head",
  ])("%s", async (source) => {
    await agrees(source);
  });
});

describe.skipIf(!REAL_BASH)("a symlink to a directory is entered where the host does", () => {
  it.each([
    "ls ld",
    "ls ld/",
    "ls -1 ld g dangling loop1",
    "ls -R ld",
    "ls -d ld ld/",
    "ls dangling/; echo $?",
    "ls -ld ld | cut -c1; ls -ld ld/ | cut -c1",
    "ls -l ld | wc -l",
    "grep -r two ld | sort",
    "rg two ld | sort",
  ])("%s", async (source) => {
    await agrees(source);
  });
});

describe.skipIf(!REAL_BASH)("sed -i replaces a symlink and leaves its target alone", () => {
  it.each([
    "chmod 640 g; sed -i s/o/0/ l; cat l; cat g; readlink l; stat -c '%a %F' l",
    "sed -i s/o/0/ chain; cat chain; cat l; readlink l",
    "sed -i s/o/0/ ld/up; cat d/up; cat g",
    "sed -i s/o/0/ l/; echo $?; readlink l; cat g",
    "sed -i s/o/0/ loop1/f; echo $?",
  ])("%s", async (source) => {
    await agrees(source);
  });
});

describe.skipIf(!REAL_BASH)("cp and mv put a file into a linked directory", () => {
  it.each([
    "cp g ld; echo $?; ls d; readlink ld",
    "mv g ld; echo $?; ls d; readlink ld",
    "cp g ld/; ls d; readlink ld",
    "cp g big ld; echo $?; ls d",
    "mv g big ld; echo $?; ls . d",
    "mv g loop1; echo $?; cat loop1",
    "mv g dangling; echo $?; cat dangling",
  ])("%s", async (source) => {
    await agrees(source);
  });
});

describe("a symlink does not hide its target's size from the retained budget", () => {
  it("refuses to search a linked file it would refuse directly", async () => {
    const fs = createFilesystem(new TestDatabase());
    fs.writeFiles([
      { path: "/repo/big", bytes: new TextEncoder().encode(BIG) },
      { path: "/repo/lbig", target: "big" },
    ]);
    const shell = createShell({
      fs,
      cwd: "/repo",
      limits: {
        maxOutputBytes: 1_000,
        maxOperations: 100,
        readBudget: 1_500_000,
        maxRetainedBytes: 64 * 1024,
      },
    });
    const direct = await shell.run("grep needle big");
    expect(direct.stderr).toContain("named search file exceeds the 65536-byte");
    const linked = await shell.run("grep needle lbig");
    expect(linked.stderr).toBe(direct.stderr);
    expect(linked.exitCode).toBe(direct.exitCode);
  });
});
