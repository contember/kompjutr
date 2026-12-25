// `rm`, `mv` and `cp` take their operands one after another, against the GNU tools through
// Bash: what an earlier operand did decides what a later one names.

import { describe, expect, it } from "vitest";

import { createFilesystem } from "../../packages/do/src/fs/filesystem.js";
import { createMountedFilesystem } from "../../packages/do/src/fs/mounted/view.js";
import type { Filesystem } from "../../packages/do/src/fs/types.js";
import { createShell } from "../../packages/do/src/shell/index.js";
import { TestDatabase } from "../helpers/db.js";
import {
  agreeWithBash,
  compareWithBash,
  REAL_BASH,
  type ShellTree,
} from "../helpers/shell-parity.js";

const TREE: ShellTree = { f: "f\n", "d/f": "d\n", "d/s/x": "x\n", "e/k": "" };

describe.skipIf(!REAL_BASH)("rm refuses `.` and `..` as GNU rm does", () => {
  it.each([
    "cd d; rm -r .; echo $?; ls ..",
    "cd d; rm -rf .; echo $?; ls ..",
    "cd d; rm -r ..; echo $?; ls ..",
    "cd d/s; rm -rf ..; echo $?; ls",
    "rm -rf ./; echo $?; ls",
    "rm -r .//; echo $?; ls",
    "rm -rf ../; echo $?; ls",
    "rm -r d/.; echo $?; ls",
    "rm -r d//.//; echo $?; ls",
    "rm -r d/..; echo $?; ls",
    "rm -rf d/s/../; echo $?; ls",
    "ln -s d ld; rm -r ld/.; echo $?; ls d",
    "ln -s d/s sub; rm -r sub/..; echo $?; ls d",
    "ln -s d ld; cd ld; rm -rf ..; echo $?; ls",
    "rm -r . f; echo $?; ls",
    "rm -r d/. e; echo $?; ls",
    "find . -maxdepth 1 -exec rm -rf {} +; ls",
    "echo d/. | xargs rm -r; ls",
  ])("%j", async (source) => {
    agreeWithBash(await compareWithBash(source, { tree: TREE }));
  });

  it.each([
    "rm .; echo $?",
    "rm -f d/..; echo $?",
    "rm -r nope/.; echo $?; ls",
    "rm -rf nope/..; echo $?; ls",
    "rm -r f/.; echo $?; ls",
    "rm -rf f/..; echo $?; ls",
    'rm -r "$EMPTY"; echo $?; ls',
    'rm -rf "$EMPTY" f; echo $?; ls',
    "mkdir ... .hidden d/..a; rm -r ... .hidden d/..a; echo $?; ls . d",
    "rm -r ./d; echo $?; ls",
    "rm -r f/. f; echo $?; ls",
    "rm -r f/.///; echo $?; ls",
    `mkdir "a'b"; rm -r "a'b/."; echo $?; ls`,
    "rm -r e/; echo $?; ls",
    "rm -rf ./d/../e; echo $?; ls",
  ])("still tells what is there: %j", async (source) => {
    agreeWithBash(await compareWithBash(source, { tree: TREE, env: { EMPTY: "" } }));
  });

  it.each([
    "ln -s d ld; rm -r ld ld/f; echo $?; ls d",
    "ln -s d ld; rm -r ld/f ld ld/s; echo $?; ls d",
    "ln -s d ld; ln -s ld l2; rm ld l2/f l2; echo $?; ls . d",
    "ln -s d ld; rm -r ld/ f; echo $?; ls . d",
    "ln -s d ld; rm -r ld/s/ f; echo $?; ls . d",
    "ln -s d ld; rm ld/; echo $?; ls . d",
    "ln -s d/s/.. dd; rm -r d/s dd/f; echo $?; ls d",
    "ln -s d ld; rm -r d/s ld/s f; echo $?; ls . d",
    "rm -rf d d/.; echo $?; ls",
    "rm -r d d/s/..; echo $?; ls",
    "rm -r d/s d/s/.. d/s/.; echo $?; ls d",
    "rm d f; echo $?; ls",
    "rm nope f; echo $?; ls",
    "rm f/x e/k; echo $?; ls . e",
    "rm f f; echo $?; ls",
    "rm -rf f f; echo $?; ls",
    "ln -s loop loop; rm -rf loop/. loop/x f; echo $?; ls",
    "cd d; rm -r ../e ../e/. . f; echo $?; ls . ..",
    "ln -s d l; echo l/. l/f | xargs -n1 rm -rf; echo $?; ls . d",
    "find f -exec rm -rf d/. \\; -o -delete; ls . d",
    // The way to the directory goes with what it holds, so the directory itself stays.
    "rm -r d/s/../../d f; echo $?; ls . d",
    "rm -rf d/s/../../d f; echo $?; ls . d",
    "ln -s d/s sub; rm -r sub/../../d f; echo $?; ls . d",
    "rm -r e/../d d/../f; echo $?; ls",
    "rm -r d/../d d/../d; echo $?; ls",
  ])("takes operands one by one: %j", async (source) => {
    agreeWithBash(await compareWithBash(source, { tree: TREE }));
  });

  it.each([
    "rm -rf d*/.; echo $?; ls . d",
    "rm -rf d*/s/..; echo $?; ls . d",
    "rm -rf */.; echo $?; ls . d",
    "rm -rf d/*/..; echo $?; ls . d",
    "rm -rf d*/; echo $?; ls",
    "ln -s e/k d/l; rm -rf */l; echo $?; ls . d",
    "echo d*/. d*/s/.. d*/./f */. d/*/../f nope*/. f*/.",
  ])("a glob keeps the dots it ends in: %j", async (source) => {
    agreeWithBash(await compareWithBash(source, { tree: TREE }));
  });
});

const STATE =
  "echo $?; find . | sort; for name in f g w/f w/n h l; do [ -f $name ] && cat $name; done; true";

/** A diagnostic may be worded differently; what is left, and the status, may not differ. */
async function leaves(source: string): Promise<void> {
  agreeWithBash(
    await compareWithBash(`{ ${source}; } 2>/dev/null; ${STATE}`, {
      tree: { ...TREE, g: "gee\n", "w/n": "keep\n" },
      env: { name: "" },
    }),
  );
}

describe.skipIf(!REAL_BASH)("mv goes on after a source it cannot move", () => {
  it.each([
    "mv nope f w",
    "mv f nope g w",
    "mv d/. f w",
    "mv f/x f w",
    "mv d/f f w",
    "mv f f w",
    "mv f ./f w",
    "mv w f w",
    "mv f nope/x",
    "mv f g nope",
    "mv f g/",
    "mv d nope/",
    "mv f nope/",
    "mv d e w",
    "mkdir w/d; mv d f w",
    "mkdir -p w/d/x; mv d f w",
    "ln -s d ld; mv ld/f d",
    "ln -s d ld; mv ld ld/f w",
    "ln -s d ld; mv ld/ w",
    "ln -s f l; mv f l",
    "ln -s f l; mv l f",
    "ln f h; mv f h",
    "ln -s w lw; mv w lw/f lw",
  ])("%s", async (source) => {
    await leaves(source);
  });
});

describe.skipIf(!REAL_BASH)("cp -r goes on after an entry it cannot copy", () => {
  // Two names at most are refused, so that the order of the messages does not matter.
  it.each([
    "mkdir -p a/z; echo 1 > a/one; echo 2 > a/z/k; mkdir one; cp -r a/. .; cat z/k",
    "mkdir -p a/z/q; echo 1 > a/zz; echo 2 > a/z/q/k; echo keep > z; cp -r a/. .; cat z zz",
    "mkdir -p a/z/q; echo 1 > a/zz; echo 2 > a/z/q/k; ln -s nope z; cp -r a/. .; cat zz; readlink z",
    "mkdir -p a/z/q; echo 1 > a/zz; echo 2 > a/z/q/k; ln -s z z; cp -r a/. .; cat zz; readlink z",
    "mkdir -p a/z/q; echo 1 > a/zz; echo 2 > a/z/q/k; ln -s e z; cp -r a/. .; cat zz; ls e",
    "mkdir -p a/z; ln f a/f; ln a/f a/z/f; echo 2 > a/z/k; cp -r a/. .; ls z",
    "mkdir -p a/z w/a; ln f a/f; ln f w/a/f; echo 2 > a/z/k; cp -r a g w; ls w/a/z",
    "mkdir -p a w/a/x; ln -s d a/x; echo 1 > a/y; cp -r a w; ls w/a",
    // What the copy did not bring, a later command would take for something else.
    "mkdir a; ln -s g l; ln f a/f; ln -s f a/l; cp -r a/. .; echo gone > l; cat g",
  ])("%s", async (source) => {
    await leaves(source);
    agreeWithBash(await compareWithBash(source, { tree: { ...TREE, g: "gee\n", "w/n": "" } }));
  });

  it("at a bounded cost for each", async () => {
    const fs = createFilesystem(new TestDatabase(), { now: () => 0 });
    const names = Array.from({ length: 900 }, (_, index) => `n${index}`);
    fs.writeFiles(names.map((name) => ({ path: `/repo/a/${name}/k`, bytes: new Uint8Array(1) })));
    fs.writeFiles(
      ["n5", "n600"].map((name) => ({ path: `/repo/w/a/${name}`, bytes: new Uint8Array(2) })),
    );
    const run = await createShell({ fs, cwd: "/repo" }).run("cp -r a w");
    expect(run.exitCode).toBe(1);
    expect(fs.readdir("/repo/w/a")).toHaveLength(900);
    expect(fs.stat("/repo/w/a/n600")?.size).toBe(2);
    expect(run.operations).toBeLessThan(30);
  });
});

it.skipIf(!REAL_BASH)("a copy that replaces a link leaves nothing of where it led", async () => {
  await leaves(
    "mkdir -p a/s b/s src; echo keep > a/f; echo old > b/f; ln -s a/s l; ln -s b/s src/l; " +
      "cat l/../f; cp -r src/l .; rm l/../f; cat a/f; ls b",
  );
});

describe.skipIf(!REAL_BASH)("cp goes on after a source it cannot copy", () => {
  it.each([
    "cp nope f w",
    "cp d f w",
    "cp d/f f w",
    "cp f f w",
    "cp -r d/. w",
    "cp -r d/s/.. w",
    "cp -r d nope/x",
    // No source directory is copied twice, whatever holds it.
    "cp -r d d/s/.. e",
    "cp -r d/. d e",
    "cp -r d/s d w",
    "mkdir -p w/d/s; echo keep > w/d/s/x; cp -r d/s d w; cat w/d/s/x",
    "ln -s d ld; cp -r ld/ d w",
    "cp -r d d w",
    "mkdir a b; echo 1 > a/n; echo 2 > b/n; cp -r a/n b/. w",
    "cp f nope/",
    "cp f g/",
    "cp -r d f",
    "mkdir w/f; cp f g w",
    // A link in the way of a file is written through, and stays.
    "ln -s f l; cp g l; readlink l",
    "ln -s nope l; cp g l; readlink l",
    "ln -s f l; cp /dev/null l; readlink l; wc -c f",
    "ln -s nope l; cp /dev/null l; readlink l",
    "chmod 600 f; cp /dev/null f; echo $?; stat -c '%a %s' f",
    "chmod 600 f; ln -s f l; cp /dev/null l; echo $?; stat -c '%a %s' f; readlink l",
    "mkdir w; chmod 755 f; ln -s ../f w/null; cp /dev/null g w; echo $?; stat -c '%a %s' f w/g",
    "mkdir w; ln -s ../f w/null; cp /dev/null g w; readlink w/null; wc -c f",
    "mkdir w; ln -s ../d w/null; cp /dev/null w; readlink w/null; ls d",
    "ln -s ../g w/f; cp f w; readlink w/f",
    "mkdir w/s; ln -s ../../g w/s/x; cp -r d/s w; readlink w/s/x",
    "mkdir w/s; ln -s nope w/s/x; cp -r d/s f w; readlink w/s/x",
    "ln -s f l; cp l f",
    "ln -s f l; cp f l",
    "ln f h; cp f h",
    "ln -s f l; cp l new; readlink new",
    "ln -s f l; cp -r l new; readlink new",
    "ln -s d ld; cp -r ld new; readlink new",
    "ln -s d ld; cp -r ld/ new; readlink new",
    // The same file, met below the operand.
    "mkdir a; ln -s ../f a/f; cp -r a/. .; readlink f",
    "mkdir a; ln -s ../f a/f; cp -r a/. . ; cp g f; cat a/f",
    "mkdir a; ln -s ../g a/f; cp -r a/. .; readlink f",
    "mkdir a; ln -s ../f a/f; ln -s f l; ln -s ../f a/l; cp -r a/. .; readlink f l",
  ])("%s", async (source) => {
    await leaves(source);
  });
});

describe.skipIf(!REAL_BASH)("sed -i gives up at a directory", () => {
  it.each([
    "sed -i s/e/E/ f d g",
    "ln -s d ld; sed -i s/e/E/ ld g",
    "ln -s d ld; sed -i s/e/E/ ld/ g",
    "sed -i s/e/E/ d/. g",
    "sed -i s/e/E/ nope g",
    "sed -i s/e/E/ f/ g",
  ])("%s", async (source) => {
    agreeWithBash(
      await compareWithBash(`${source}; echo $?; cat f g`, { tree: { ...TREE, g: "gee\n" } }),
    );
  });
});

/** What is left of `/repo/d/f` and `/repo/f` after `source`. */
async function left(fs: Filesystem, cwd: string, source: string): Promise<(string | number)[]> {
  const run = await createShell({ fs, cwd }).run(source);
  return [run.exitCode, ...["/repo/d/f", "/repo/f"].filter((path) => fs.exists(path))];
}

function seeded(): Filesystem {
  const fs = createFilesystem(new TestDatabase(), { now: () => 0 });
  fs.writeFiles(["/repo/d/f", "/repo/f"].map((path) => ({ path, bytes: new Uint8Array(1) })));
  return fs;
}

// Bash would act on the root of the host, so these have only their own side.
it.each([
  ["/repo", "rm -rf .. f"],
  ["/repo", "rm -rf / f"],
  ["/repo", "rm -rf /repo/.. f"],
  ["/", "rm -rf . repo/f"],
  ["/", "rm -rf repo/.. repo/f"],
  ["/", "ln -s / r; rm -rf r/. repo/f"],
  ["/", "ln -s / r; rm -rf r/ repo/f"],
  ["/repo", "ln -s / r; rm -r r// f"],
  ["/repo", "ln -s .. r; ln -s r/ rr; rm -rf rr/ f"],
])("rm keeps the root, in %s: %s", async (cwd, source) => {
  expect(await left(seeded(), cwd, source)).toEqual([1, "/repo/d/f"]);
});

it.each([
  "rm -rf . f",
  "rm -rf d/.. f",
  "rm -rf ../ro/. f",
  "rm -rf .. f",
  "rm -rf ../ro f",
  "rm -rf ../ro/k f",
])("rm goes on beside a mount and a read-only directory: %s", async (source) => {
  const base = seeded();
  base.mkdir("/ro");
  base.writeFiles([{ path: "/ro/k", bytes: new Uint8Array(1) }]);
  const view = createMountedFilesystem(base, [
    { path: "/w/repo", source: "/repo", mode: "rw" },
    { path: "/w/ro", source: "/ro", mode: "ro" },
  ]);
  const run = await createShell({ fs: view, cwd: "/w/repo" }).run(source);
  expect([run.exitCode, base.exists("/repo/f")]).toEqual([1, false]);
  expect(["/ro/k", "/repo/d/f"].filter((path) => base.exists(path))).toHaveLength(2);
});

describe("two mounts of one directory", () => {
  it.each([
    "(cd /rw); rm f",
    "cd /ro; (cd /rw); rm f",
    "cd /ro; cp f /rw; rm f",
    "cd /ro; (cd /rw; rm nope); echo x > f",
    "cd /rw; cd /ro; rm f",
  ])("the shell stays in the read-only one: %s", async (source) => {
    const base = seeded();
    const view = createMountedFilesystem(base, [
      { path: "/ro", source: "/repo", mode: "ro" },
      { path: "/rw", source: "/repo", mode: "rw" },
    ]);
    expect((await createShell({ fs: view, cwd: "/ro" }).run(source)).exitCode).toBe(1);
    expect(base.stat("/repo/f")?.size).toBe(1);
  });
});

it.each(["ln -f nope f", "ln -vf nope f", "ln -f d f", "ln -s f l; ln -f l f"])(
  "keeps the file nothing can be linked over: %s",
  async (source) => {
    expect((await left(seeded(), "/repo", source)).slice(1)).toEqual(["/repo/d/f", "/repo/f"]);
  },
);

it("a link in the way costs a copy only its own operations", async () => {
  const operations = async (links: number): Promise<number> => {
    const fs = createFilesystem(new TestDatabase(), { now: () => 0 });
    const names = Array.from({ length: 1_500 }, (_, index) => `f${index}`);
    fs.writeFiles(names.map((name) => ({ path: `/repo/d/${name}`, bytes: new Uint8Array(1) })));
    fs.writeFiles([{ path: "/repo/p", bytes: new Uint8Array(2) }]);
    fs.makeDirectories(["/repo/out/d"]);
    fs.writeFiles(
      names.slice(0, links).map((name) => ({ path: `/repo/out/d/${name}`, target: "../../p" })),
    );
    const run = await createShell({ fs, cwd: "/repo" }).run("cp -r d out");
    expect([run.exitCode, fs.stat("/repo/p")?.size]).toEqual([0, links > 0 ? 1 : 2]);
    expect(fs.readdir("/repo/out/d")).toHaveLength(1_500);
    return run.operations;
  };
  const plain = await operations(0);
  expect(await operations(1)).toBeLessThanOrEqual(plain + 8);
  expect(await operations(10)).toBeLessThanOrEqual(plain + 80);
});

it.each(["rm -r e/../files", "ln -s files l; rm -r l/"])(
  "rm empties a directory by pages: %s",
  async (source) => {
    const fs = createFilesystem(new TestDatabase(), { now: () => 0 });
    const names = Array.from({ length: 2_500 }, (_, index) => `/repo/files/f${index}`);
    fs.writeFiles(["/repo/e/k", ...names].map((path) => ({ path, bytes: new Uint8Array(1) })));
    const run = await createShell({ fs, cwd: "/repo" }).run(source);
    expect(fs.exists("/repo/files") ? fs.readdir("/repo/files") : []).toEqual([]);
    expect(run.operations).toBeLessThan(20);
  },
);

it("rm removes thousands of files after a link within its operations", async () => {
  const fs = createFilesystem(new TestDatabase(), { now: () => 0 });
  const names = Array.from({ length: 5_100 }, (_, index) => `/repo/files/f${index}`);
  fs.writeFiles(["/repo/g", ...names].map((path) => ({ path, bytes: new Uint8Array(1) })));
  fs.makeDirectories(["/repo/d/x"]);
  const run = await createShell({ fs, cwd: "/repo" }).run(
    "ln -s d/x link; rm link x/../g files/*; echo $?; ls files | wc -l; ls",
  );
  expect(run.stdout).toBe("1\n0\nd\nfiles\ng\n");
});
