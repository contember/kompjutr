// `add` in a directory whose files the outer repository tracks and where another repository
// was made later. The tracked files stay the outer repository's, as `status` shows them and as
// in Git; the inner repository's own files are left to it, where Git would stage them.

import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createEngine, type Engine, type EngineKind } from "../helpers/differential/engine.js";
import { GitFixture } from "../helpers/git.js";

const ENGINES: EngineKind[] = ["local", "durable-object"];
const TRACKED = ["src/x/b.txt", "src/x/d/e.txt", "src/x/gone.txt", "top.txt"];

interface Side {
  write(path: string, text: string): void;
  remove(path: string): void;
  symlink(path: string, target: string): void;
  run(argv: readonly string[]): Promise<string>;
}

function kompjutrSide(engine: Engine): Side {
  return {
    write: (path, text) => engine.write(path, Buffer.from(text), false),
    remove: (path) => engine.remove(path),
    symlink: (path, target) => engine.symlink(path, target),
    async run(argv) {
      const result = await engine.git.runCli({ argv, cwd: "/" });
      expect(result.stderr).toBe("");
      return result.stdout.trimEnd();
    },
  };
}

function gitSide(fixture: GitFixture): Side {
  return {
    write: (path, text) => void fixture.write(path, text),
    remove: (path) => void fixture.remove(path),
    symlink: (path, target) => symlinkSync(target, join(fixture.dir, path)),
    run: async (argv) => fixture.git(...argv),
  };
}

async function prepare(side: Side): Promise<void> {
  for (const path of TRACKED) side.write(path, "one\n");
  await side.run(["add", "-A"]);
  await side.run(["commit", "-m", "base"]);
  await side.run(["status"]);
  await side.run(["init", "src/x"]);
}

const change = (side: Side): void => {
  side.write("src/x/b.txt", "two\n");
  side.write("top.txt", "two\n");
  side.remove("src/x/gone.txt");
};

describe.each(ENGINES)("add beside an inner repository, %s", (kind) => {
  async function onBoth(act: (side: Side) => Promise<void>): Promise<void> {
    const engine = createEngine(kind);
    const fixture = new GitFixture().init();
    try {
      await engine.git.init();
      const sides = [kompjutrSide(engine), gitSide(fixture)];
      for (const side of sides) await act(side);
      const [ours, git] = await Promise.all(
        sides.map((side) => side.run(["status", "--porcelain"])),
      );
      expect(ours).toBe(git);
      expect(await engine.git.lsFiles()).toEqual(fixture.git("ls-files").split("\n"));
    } finally {
      engine.dispose();
      fixture.dispose();
    }
  }

  const ADDS = [
    ["add", "-A"],
    ["add", "."],
    ["add", "-u"],
    ["add", "src"],
    ["add", "src/x"],
    ["add", "src/x/*"],
    ["add", "*.txt"],
    ["commit", "-a", "-m", "all"],
  ];
  it.each(ADDS)("keeps unchanged files: %s %s", async (...argv) => {
    await onBoth(async (side) => {
      await prepare(side);
      side.write("top.txt", "two\n");
      await side.run(argv.filter((arg) => arg !== undefined));
    });
  });

  it.each(ADDS)("stages what changed: %s %s", async (...argv) => {
    await onBoth(async (side) => {
      await prepare(side);
      change(side);
      await side.run(argv.filter((arg) => arg !== undefined));
    });
  });

  it("stages the removal of a directory that is gone", async () => {
    await onBoth(async (side) => {
      await prepare(side);
      side.remove("src/x");
      await side.run(["add", "-A"]);
    });
  });

  // The registration outlives the directory, and a tracked file stands there again.
  it.each(["file", "changed file", "symlink"])("keeps a %s in the root's place", async (now) => {
    for (const argv of [
      ["add", "-A"],
      ["add", "."],
      ["add", "-u"],
      ["add", "x"],
      ["add", "*"],
      ["commit", "-a", "-m", "all"],
    ]) {
      await onBoth(async (side) => {
        const put = (text: string): void =>
          now === "symlink" ? side.symlink("x", "t") : side.write("x", text);
        put("one");
        side.write("t", "one\n");
        await side.run(["add", "-A"]);
        await side.run(["commit", "-m", "base"]);
        side.remove("x");
        await side.run(["init", "x"]);
        side.remove("x");
        put(now === "changed file" ? "two" : "one");
        side.write("t", "two\n");
        await side.run(["status"]);
        await side.run(argv);
      });
    }
  });

  it("keeps to each of several nested repositories, and to their siblings", async () => {
    await onBoth(async (side) => {
      for (const path of ["x/a", "x/d/a", "x/d/b", "x-y/a", "x.t", "lib/x/a"])
        side.write(path, "one\n");
      await side.run(["add", "-A"]);
      await side.run(["commit", "-m", "base"]);
      for (const root of ["x", "x/d", "x-y", "lib/x"]) await side.run(["init", root]);
      for (const path of ["x/a", "x-y/a", "x.t", "lib/x/a"]) side.write(path, "two\n");
      side.remove("x/d/a");
      await side.run(["add", "-A"]);
    });
  });

  it("leaves the inner repository's own files out", async () => {
    for (const paths of [[], ["."], ["src/x"], ["*.txt"]]) {
      const engine = createEngine(kind);
      try {
        await engine.git.init();
        const side = kompjutrSide(engine);
        await prepare(side);
        change(side);
        side.write("src/x/own.txt", "inner\n");
        await engine.git.add(paths.length === 0 ? { paths, all: true } : { paths });
        expect(await engine.git.lsFiles()).toEqual(["src/x/b.txt", "src/x/d/e.txt", "top.txt"]);
      } finally {
        engine.dispose();
      }
    }
  });

  it("a snapshot through a scratch index holds the same files", async () => {
    const engine = createEngine(kind);
    try {
      await engine.git.init();
      const side = kompjutrSide(engine);
      await prepare(side);
      change(side);
      side.write("src/x/own.txt", "inner\n");
      const tree = await engine.git.withScratchIndex({ name: "snapshot" }, (index) => {
        index.readTree({ tree: "HEAD" });
        index.add({ paths: ["."], all: true });
        return index.writeTree();
      });
      await side.run(["add", "-A"]);
      await engine.git.commit({ message: "all" });
      expect(tree).toBe(await engine.git.revParse({ ref: "HEAD^{tree}" }));
      expect(await engine.git.lsFiles()).toEqual(["src/x/b.txt", "src/x/d/e.txt", "top.txt"]);
    } finally {
      engine.dispose();
    }
  });
});
