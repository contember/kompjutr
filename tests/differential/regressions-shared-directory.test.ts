// A repository made inside a directory whose files the outer repository tracks. Git goes on
// treating those files as the outer repository's: a checkout, reset or restore brings them back,
// whether the inner repository is still there or not, and leaves the inner one's own files.

import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readDisk } from "../helpers/differential/disk.js";
import type { Engine, EngineKind } from "../helpers/differential/engine.js";
import { createWorld, type DifferentialWorld } from "../helpers/differential/world.js";

const ENGINES: EngineKind[] = ["local", "durable-object"];

/** What the outer repository did in the directory since `base`. */
const EDITS = ["committed", "uncommitted", "untracked"] as const;
type Edit = (typeof EDITS)[number];

const COMMANDS = [
  ["reset", "--hard", "base"],
  ["checkout", "-f", "base"],
  ["checkout", "base", "--", "src/x/b.txt"],
  ["checkout", "base", "--", "src/x"],
  ["checkout", "base", "--", "."],
  ["restore", "--source=base", "src/x/b.txt"],
  ["restore", "--source=base", "."],
];

interface Side {
  write(path: string, text: string): void;
  remove(path: string): void;
  run(argv: readonly string[]): Promise<number>;
  initInner(): Promise<void>;
}

function kompjutrSide({ engine }: DifferentialWorld): Side {
  return {
    write: (path, text) => engine.write(path, Buffer.from(text), false),
    remove: (path) => engine.remove(path),
    run: async (argv) => (await engine.git.runCli({ argv, cwd: "/" })).exitCode,
    initInner: () => engine.git.init({ dir: "/src/x" }).then(() => undefined),
  };
}

function gitSide({ mirror }: DifferentialWorld): Side {
  return {
    write: (path, text) => void mirror.write(path, text),
    remove: (path) => void mirror.remove(path),
    async run(argv) {
      try {
        mirror.git(...argv);
        return 0;
      } catch {
        return 1;
      }
    },
    initInner: async () => void mirror.git("init", "-q", "src/x"),
  };
}

const files = (entries: ReturnType<Engine["read"]>) =>
  entries.filter(({ type, path }) => type !== "dir" && !/(^|\/)\.git(\/|$)/.test(path));

async function expectSame(world: DifferentialWorld): Promise<void> {
  expect(files(world.engine.read())).toEqual(files(readDisk(world.mirror.dir, ".git")));
  const staged = await world.engine.git.runCli({ argv: ["ls-files"], cwd: "/" });
  expect(staged.stdout.trimEnd()).toBe(world.mirror.git("ls-files"));
}

async function prepare(side: Side, edit: Edit, inner: "kept" | "gone"): Promise<void> {
  const ok = async (...argv: string[]): Promise<void> => expect(await side.run(argv)).toBe(0);
  for (const path of ["src/x/b.txt", "src/x/d/e.txt", "top.txt"]) side.write(path, "one\n");
  await ok("add", "-A");
  await ok("commit", "-m", "base");
  await ok("branch", "base");
  if (edit === "untracked") {
    side.remove("src/x");
    await ok("add", "-A");
  } else {
    side.write("src/x/b.txt", "two\n");
    if (edit === "committed") await ok("add", "-A");
  }
  if (edit !== "uncommitted") await ok("commit", "-m", "edit");
  await ok("status");
  side.write("src/x/own.txt", "inner\n");
  await side.initInner();
  if (inner === "gone") side.remove("src/x");
}

describe.each(ENGINES)("files shared with an inner repository, %s", (kind) => {
  for (const edit of EDITS) {
    for (const inner of ["kept", "gone"] as const) {
      it.each(COMMANDS)(
        `${edit} change, inner repository ${inner}: %s %s %s %s`,
        async (...argv) => {
          const world = await createWorld("init", kind);
          try {
            for (const side of [kompjutrSide(world), gitSide(world)]) {
              await prepare(side, edit, inner);
              expect(await side.run(argv)).toBe(0);
            }
            await expectSame(world);
          } finally {
            await world.dispose();
          }
        },
      );
    }
  }

  it.each([
    ["restore", "src/x/b.txt"],
    ["restore", "."],
    ["checkout", "HEAD", "--", "."],
    ["reset", "--hard"],
  ])("an uncommitted change goes with %s %s", async (...argv) => {
    const world = await createWorld("init", kind);
    try {
      for (const side of [kompjutrSide(world), gitSide(world)]) {
        await prepare(side, "uncommitted", "kept");
        expect(await side.run(argv)).toBe(0);
      }
      await expectSame(world);
    } finally {
      await world.dispose();
    }
  });

  it("typed checkout and hard reset do the same", async () => {
    for (const edit of EDITS) {
      for (const command of ["reset", "force", "paths"] as const) {
        const world = await createWorld("init", kind);
        try {
          await prepare(kompjutrSide(world), edit, "kept");
          const { git } = world.engine;
          if (command === "reset") await git.reset({ hard: true, ref: "base" });
          else if (command === "force") await git.checkout({ ref: "base", force: true });
          else await git.checkout({ ref: "base", paths: ["src/x/b.txt", "src/x/d"] });
          const contents = files(world.engine.read()).map((entry) =>
            entry.type === "file"
              ? [entry.path, Buffer.from(entry.content ?? "", "hex").toString()]
              : [],
          );
          expect(contents).toEqual([
            ["src/x/b.txt", "one\n"],
            ["src/x/d/e.txt", "one\n"],
            ["src/x/own.txt", "inner\n"],
            ["top.txt", "one\n"],
          ]);
        } finally {
          await world.dispose();
        }
      }
    }
  });

  it("a switch is refused over the inner repository's own file, and made without one", async () => {
    for (const own of [true, false]) {
      const world = await createWorld("init", kind);
      try {
        for (const side of [kompjutrSide(world), gitSide(world)]) {
          await prepare(side, "untracked", "kept");
          if (own) side.write("src/x/b.txt", "inner\n");
          expect((await side.run(["checkout", "base"])) === 0).toBe(!own);
        }
        await expectSame(world);
      } finally {
        await world.dispose();
      }
    }
  });

  it("a target without the directory takes the tracked files and leaves the inner repository", async () => {
    for (const own of [true, false]) {
      const world = await createWorld("init", kind);
      try {
        const git = gitSide(world);
        for (const side of [kompjutrSide(world), git]) {
          await prepare(side, "untracked", "gone");
          expect(await side.run(["branch", "without"])).toBe(0);
          expect(await side.run(["reset", "--hard", "base"])).toBe(0);
          if (own) side.write("src/x/own.txt", "inner\n");
          // The registration outlived the directory; Git's repository went with it.
          if (side === git) await side.initInner();
          expect(await side.run(["reset", "--hard", "without"])).toBe(0);
        }
        await expectSame(world);
        // Git's repository directory keeps its `.git`; ours is its root alone.
        expect(world.engine.read()).toContainEqual({ path: "src/x", type: "dir" });
      } finally {
        await world.dispose();
      }
    }
  });

  it.each(["src/x", "src"])(
    "a file in the target at %s is refused, where Git deletes the inner repository",
    async (path) => {
      const world = await createWorld("init", kind);
      try {
        const side = kompjutrSide(world);
        const { git } = world.engine;
        side.write(path, "file\n");
        side.write("top.txt", "one\n");
        await git.add({ paths: [], all: true });
        await git.commit({ message: "file" });
        await git.branch({ name: "file" });
        side.remove(path);
        side.write("src/x/b.txt", "two\n");
        await git.add({ paths: [], all: true });
        await git.commit({ message: "directory" });
        side.write("src/x/own.txt", "inner\n");
        await side.initInner();
        const before = world.engine.read();
        for (const run of [
          () => git.reset({ hard: true, ref: "file" }),
          () => git.checkout({ ref: "file", force: true }),
          () => git.checkout({ ref: "file" }),
        ]) {
          await expect(run()).rejects.toMatchObject({ code: "ECHECKOUTFAIL" });
          expect(world.engine.read()).toEqual(before);
        }
        // Once the inner repository is gone, nothing is left to protect.
        side.remove("src");
        await git.reset({ hard: true, ref: "file" });
        expect(files(world.engine.read()).map((entry) => entry.path)).toEqual([path, "top.txt"]);
      } finally {
        await world.dispose();
      }
    },
  );

  // The directory that took a tracked file's place holds the nested repository, or is it.
  describe.each([
    ["f", "f"],
    ["f", "f/n"],
    ["x/f", "x/f"],
    ["x/f", "x/f/n"],
  ])("a file tracked at %s, a repository at %s", (path, root) => {
    const replaced = async (world: DifferentialWorld): Promise<Side> => {
      const side = kompjutrSide(world);
      const { git } = world.engine;
      for (const file of [path, "x/b", "top"]) side.write(file, "one\n");
      await git.add({ paths: [], all: true });
      await git.commit({ message: "base" });
      await git.branch({ name: "base" });
      if (path === "x/f") await git.init({ dir: "/x" });
      side.remove(path);
      side.write(`${path}/mine`, "outer\n");
      side.write(`${root}/own`, "inner\n");
      await git.init({ dir: `/${root}` });
      side.write("top", "two\n");
      return side;
    };

    it.each([
      ["reset", "--hard"],
      ["checkout", "-f", "base"],
      ["checkout", "HEAD", "--", "."],
      ["checkout", "base", "--", path],
      ["restore", "."],
      ["restore", path],
      ["restore", "--source=base", path],
    ])("%s %s %s %s is refused and changes nothing", async (...argv) => {
      const world = await createWorld("init", kind);
      try {
        const side = await replaced(world);
        const before = world.engine.read();
        expect(await side.run(argv)).not.toBe(0);
        expect(world.engine.read()).toEqual(before);
      } finally {
        await world.dispose();
      }
    });

    it("what does not write that file goes through", async () => {
      const world = await createWorld("init", kind);
      try {
        const side = await replaced(world);
        const nested = () => world.engine.read().filter((entry) => entry.path.startsWith(path));
        const before = nested();
        expect(await side.run(["restore", "top"])).toBe(0);
        expect(await side.run(["checkout", "base", "--", "top", "x/b"])).toBe(0);
        expect(await side.run(["checkout", "-b", "other"])).toBe(0);
        expect(await side.run(["checkout", "base"])).toBe(0);
        expect(nested()).toEqual(before);
      } finally {
        await world.dispose();
      }
    });
  });

  it("another path is checked out beside a directory the target has as a file", async () => {
    const world = await createWorld("init", kind);
    try {
      const git = gitSide(world);
      for (const side of [kompjutrSide(world), git]) {
        for (const path of ["src", "top"]) side.write(path, "one\n");
        for (const argv of [
          ["add", "-A"],
          ["commit", "-m", "base"],
          ["branch", "base"],
        ]) {
          expect(await side.run(argv)).toBe(0);
        }
        side.remove("src");
        side.write("top", "two\n");
        expect(await side.run(["commit", "-a", "-m", "without"])).toBe(0);
        side.write("src/x/own", "inner\n");
        await side.initInner();
        expect(await side.run(["checkout", "base", "--", "top"])).toBe(0);
      }
      await expectSame(world);
    } finally {
      await world.dispose();
    }
  });

  it("a tracked symlink above a root is no directory in its place", async () => {
    for (const argv of [
      ["reset", "--hard"],
      ["checkout", "-f", "main"],
      ["restore", "."],
      ["checkout", "HEAD", "--", "."],
    ]) {
      const world = await createWorld("init", kind);
      try {
        for (const side of [kompjutrSide(world), gitSide(world)]) {
          side.write("src/x/a", "one\n");
          side.write("top", "one\n");
          await side.initInner();
          side.remove("src");
          side.write("lib/x/a", "one\n");
        }
        world.engine.symlink("src", "lib");
        symlinkSync("lib", join(world.mirror.dir, "src"));
        for (const side of [kompjutrSide(world), gitSide(world)]) {
          for (const step of [
            ["add", "-A"],
            ["commit", "-m", "base"],
          ])
            expect(await side.run(step)).toBe(0);
          side.write("top", "two\n");
          expect(await side.run(argv)).toBe(0);
        }
        await expectSame(world);
      } finally {
        await world.dispose();
      }
    }
  });

  it("a symlink out of the workspace above a root stands in the way of nothing", async () => {
    const world = await createWorld("init", kind);
    try {
      const side = kompjutrSide(world);
      side.write("top", "one\n");
      for (const step of [
        ["add", "-A"],
        ["commit", "-m", "base"],
      ])
        expect(await side.run(step)).toBe(0);
      side.write("src/x/own", "inner\n");
      await side.initInner();
      side.remove("src");
      world.engine.symlink("src", "/etc");
      side.write("top", "two\n");
      expect(await side.run(["checkout", "HEAD", "--", "top"])).toBe(0);
      expect(await side.run(["reset", "--hard"])).toBe(0);
    } finally {
      await world.dispose();
    }
  });

  it("a symlink loop above a root that is gone stands in the way of nothing", async () => {
    for (const argv of [
      ["reset", "--hard", "base"],
      ["checkout", "base"],
      ["restore", "top"],
    ]) {
      const world = await createWorld("init", kind);
      try {
        for (const side of [kompjutrSide(world), gitSide(world)]) {
          side.write("top", "one\n");
          for (const step of [
            ["add", "-A"],
            ["commit", "-m", "base"],
            ["branch", "base"],
          ]) {
            expect(await side.run(step)).toBe(0);
          }
          side.write("src/x/own", "inner\n");
          await side.initInner();
          side.remove("src");
        }
        world.engine.symlink("src", "src");
        symlinkSync("src", join(world.mirror.dir, "src"));
        for (const side of [kompjutrSide(world), gitSide(world)]) {
          expect(await side.run(argv)).toBe(0);
        }
        await expectSame(world);
      } finally {
        await world.dispose();
      }
    }
  });

  it.each(["src/x", "other"])(
    "a file standing where the index has a directory is restored, in %s",
    async (directory) => {
      for (const argv of [
        ["reset", "--hard", "base"],
        ["checkout", "-f", "base"],
      ]) {
        const world = await createWorld("init", kind);
        try {
          for (const side of [kompjutrSide(world), gitSide(world)]) {
            side.write(`${directory}/sub`, "file\n");
            side.write(`${directory}/keep`, "one\n");
            for (const step of [
              ["add", "-A"],
              ["commit", "-m", "base"],
              ["branch", "base"],
            ]) {
              expect(await side.run(step)).toBe(0);
            }
            side.remove(`${directory}/sub`);
            side.write(`${directory}/sub/g`, "two\n");
            for (const step of [
              ["add", "-A"],
              ["commit", "-m", "directory"],
            ]) {
              expect(await side.run(step)).toBe(0);
            }
            side.write("src/x/own", "inner\n");
            await side.initInner();
            side.remove(`${directory}/sub`);
            side.write(`${directory}/sub`, "edited\n");
            expect(await side.run(argv)).toBe(0);
          }
          await expectSame(world);
        } finally {
          await world.dispose();
        }
      }
    },
  );

  it("the inner repositories see what the outer one restored", async () => {
    const world = await createWorld("init", kind);
    try {
      const inner = ["src/x", "src/x/d"];
      const { git } = world.engine;
      for (const side of [kompjutrSide(world), gitSide(world)])
        await prepare(side, "committed", "kept");
      await git.init({ dir: "/src/x/d" });
      world.mirror.git("init", "-q", "src/x/d");
      for (const dir of inner) {
        const file = dir === "src/x" ? "b.txt" : "e.txt";
        await git.add({ dir: `/${dir}`, paths: [file] });
        await git.commit({ dir: `/${dir}`, message: "inner" });
        await git.status({ dir: `/${dir}` });
        world.mirror.git("-C", dir, "add", file);
        world.mirror.git("-C", dir, "commit", "-q", "-m", "inner");
      }
      for (const side of [kompjutrSide(world), gitSide(world)]) {
        side.write("src/x/d/e.txt", "two\n");
        expect(await side.run(["reset", "--hard", "base"])).toBe(0);
      }
      await expectSame(world);
      const tracked = (status: string): string[] =>
        status.split("\n").filter((line) => line !== "" && !line.startsWith("??"));
      for (const dir of inner) {
        const ours = await git.runCli({ argv: ["status", "--porcelain"], cwd: `/${dir}` });
        const theirs = world.mirror.gitResult("-C", dir, "status", "--porcelain").stdout;
        expect([dir, tracked(ours.stdout)]).toEqual([dir, tracked(theirs)]);
        expect(tracked(theirs)).toEqual(dir === "src/x" ? [" M b.txt"] : []);
      }
    } finally {
      await world.dispose();
    }
  });

  // As over any ignored file: the outer repository's own tracked file takes its place.
  it("a switch overwrites a shared file the outer repository ignores", async () => {
    const world = await createWorld("init", kind);
    try {
      for (const side of [kompjutrSide(world), gitSide(world)]) {
        await prepare(side, "untracked", "kept");
        side.write(".gitignore", "src/x\n");
        side.write("src/x/b.txt", "inner\n");
        expect(await side.run(["checkout", "base"])).toBe(0);
      }
      await expectSame(world);
    } finally {
      await world.dispose();
    }
  });
});
