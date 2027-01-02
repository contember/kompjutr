// A repository made inside a directory whose files the outer repository tracks. Git goes on
// treating those files as the outer repository's: a checkout, reset or restore brings them back,
// whether the inner repository is still there or not, and leaves the inner one's own files.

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
});
