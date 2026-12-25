// Globs and `find` below a symlink to a directory, against the host tools through
// Bash. The store names what lies there by its real path, while Bash and find print
// it below the directory as typed. The seed holds regular files only, so each script
// makes its own links.

import { describe, expect, it } from "vitest";

import { createFilesystem } from "../../packages/do/src/fs/filesystem.js";
import { createShell } from "../../packages/do/src/shell/index.js";
import { TestDatabase } from "../helpers/db.js";
import { agreeWithBash, compareWithBash, REAL_BASH } from "../helpers/shell-parity.js";

const TREE = {
  f: "one\n",
  "d/f": "two\n",
  "d/in": "two in\n",
  "d/s/deep": "deep\n",
  "e/keep": "keep\n",
};
const LINKS = 'ln -s d ld; ln -s "$(pwd)/d/s" abs; ln -s ld chain; ln -s ../d/s e/rel; ln -s f lf';

async function agrees(source: string): Promise<void> {
  agreeWithBash(
    await compareWithBash(`${LINKS}\n${source}`, { tree: TREE, env: { W: "", name: "" } }),
  );
}

describe("the linked directory suite has something to compare against", () => {
  it("found GNU bash", () => {
    expect(REAL_BASH).toBe(true);
  });
});

describe.skipIf(!REAL_BASH)("a glob below a linked directory", () => {
  it.each([
    "echo ld/*",
    "cat ld/f*",
    "wc -c ld/f ld/i*",
    "grep two ld/*",
    "ls ld/*",
    "ls -d ld/*",
    "echo ld/s/*",
    "echo chain/s/*",
    "echo e/rel/* abs/d*",
    "echo ld//* ./ld/* ld/./s/*",
    "echo ld/?  ld/[fi]* ld/*/deep",
    "echo 'ld'/* \"ld/\"i*",
    "echo ld/nope* lf/* f/*",
    "for name in ld/*; do echo $name; done",
    "cd ld; echo * s/* */deep",
    "cd ld/s; echo *",
    'W=$(pwd); [ "$(echo $W/ld/*)" = "$W/ld/f $W/ld/in $W/ld/s" ]; echo $?',
    'W=$(pwd); cat "$W"/ld/i*',
    "mkdir 'a b'; echo > 'a b/c'; ln -s 'a b' 'l b'; echo l\\ b/* 'l b'/c*",
    "mkdir 'x[y'; echo > 'x[y/z'; ln -s 'x[y' 'q[r'; echo 'q[r'/* q\\[r/z*",
  ])("%s", async (source) => {
    await agrees(source);
  });

  it.each([
    "rm ld/i*",
    "rm -r ld/*",
    "mv ld/f* moved",
    "mv ld/* e",
    "cp ld/f* e",
    "mkdir t; cp -r ld/* t",
    "mkdir t; cp -r ld/s t/new",
    "echo new > ld/i*",
    "sed -i s/two/2/ ld/f*",
    "(cd ld/s; rm *)",
  ])("%s", async (source) => {
    await agrees(
      `{ ${source}; } 2> /dev/null; echo $?; ls . d d/s e; [ -d t ] && ls t t/*; cat f d/f d/in 2> /dev/null; cat e/f e/in moved 2> /dev/null; true`,
    );
  });

  it("matches nothing below a loop of links", async () => {
    await agrees("ln -s two one; ln -s one two; echo one/* one/x/*; echo $?");
  });

  it("matches nothing where Bash would be given different names", async () => {
    // Read as text, `..` leads beside the link; `*/` and `*/.` would let files through.
    const patterns = "ld/s/../* ld/*/ ld/*/. ld/*/./deep";
    const { ours } = await compareWithBash(`${LINKS}\necho ${patterns}`, { tree: TREE });
    expect(new TextDecoder().decode(ours.stdout)).toBe(`${patterns}\n`);
  });
});

describe.skipIf(!REAL_BASH)("find below a linked directory", () => {
  it.each([
    "find ld/ -name in",
    "find ld/s -name deep",
    "find ld/. -name in",
    "find ld/s/ -name 'd*' -print",
    "find ld/ e/ chain/ -name 'dee?' | sort",
    "find ld -name in",
    "find ld/ -name nope",
    "find ld/ -name deep -path '*s/*'",
    "cd ld; find . | sort",
    "cd ld; find . -name deep",
    "cd ld; find -name in",
    "cd ld; find s ./s -name deep",
    'W=$(pwd); find "$W/ld/" -name deep | sed "s#$W##"',
    "find ld/ -name in -delete; ls d",
    "cd ld/s; find . -type f -delete; ls ../../d/s; echo $?",
  ])("%s", async (source) => {
    await agrees(source);
  });

  it("finds by name below a link whose target has a long path", async () => {
    const long = `d/${"long".repeat(15)}`;
    await agrees(
      `mkdir ${long}; echo > ${long}/one; ln -s ${long} v; echo v/* v/o*; find v/ -name one; find v/ -name 'on*'`,
    );
  });
});

describe("the cost of a glob and a find", () => {
  const operations = async (source: string): Promise<number> => {
    const fs = createFilesystem(new TestDatabase());
    fs.writeFiles(
      ["/repo/d/a", "/repo/d/b", "/repo/d/s/c"].map((path) => ({ path, bytes: new Uint8Array(1) })),
    );
    fs.symlink("d", "/repo/ld");
    return (await createShell({ fs, cwd: "/repo" }).run(source)).operations;
  };

  it("grows only where nothing matches as typed", async () => {
    expect(await operations("echo d/* /repo/d/* *")).toBe(3);
    // Whether a link is the reason costs one lookup, and reading behind it one page.
    expect(await operations("echo d/nope*")).toBe(2);
    expect(await operations("echo ld/*")).toBe(3);
  });

  it("does not grow when a reader wants one name of many", async () => {
    const fs = createFilesystem(new TestDatabase());
    const bytes = new Uint8Array(1);
    fs.writeFiles(Array.from({ length: 5_000 }, (_, at) => ({ path: `/repo/d/f${at}`, bytes })));
    fs.writeFiles([{ path: "/repo/d/z", bytes }]);
    const run = await createShell({ fs, cwd: "/repo" }).run("find d -name 'z*' | head -1");
    expect(run.stdout).toBe("d/z\n");
    expect(run.operations).toBeLessThan(12);
  });

  it("is one lookup for the names of what find met through a link", async () => {
    expect(await operations("find d/ -name c")).toBe(2);
    expect(await operations("find ld/ -name c")).toBe(3);
  });
});
