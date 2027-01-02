// `clean` beside and inside other repositories with a real `.git`. Git leaves them whole.

import { describe, expect, it } from "vitest";
import { readDisk } from "../helpers/differential/disk.js";
import { createEngine, type EngineKind } from "../helpers/differential/engine.js";
import type { Op } from "../helpers/differential/ops.js";
import { createWorld } from "../helpers/differential/world.js";

const write = (path: string, text: string): Op => ({ op: "write", path, content: { text } });
const repository = (path: string): Op[] => [
  write(`${path}/.git/HEAD`, "ref: refs/heads/main\n"),
  write(`${path}/.git/objects/info/empty`, ""),
  write(`${path}/.git/refs/heads/.keep`, ""),
  write(`${path}/-first`, "x\n"),
  write(`${path}/file`, "x\n"),
  write(`${path}/below/file`, "x\n"),
];
const BASE: Op[] = [
  write(".gitignore", "*.log\n"),
  write("t", "t\n"),
  write("d/t", "t\n"),
  { op: "addAll" },
  { op: "commit", message: "one" },
];
const SHAPES: Record<string, Op[]> = {
  "at the top": [...repository("sub"), write("other/x", "x\n")],
  "deep below an untracked directory": [
    ...repository("deep/a/repo"),
    write("deep/a/x", "x\n"),
    write("deep/b/x", "x\n"),
  ],
  "below a tracked directory": [...repository("d/repo"), write("d/x", "x\n")],
  "one in another": [...repository("sub"), ...repository("sub/inner")],
  "in the place of a tracked file": [{ op: "remove", path: "t" }, ...repository("t")],
  "ignored file in it": [...repository("sub"), write("sub/a.log", "l\n")],
  "beside work in the place of a tracked file": [
    { op: "remove", path: "t" },
    ...repository("t/r"),
    write("t/r/a.log", "l\n"),
    write("t/work/x", "x\n"),
  ],
  "with an ignored directory, in the place of a tracked file": [
    write(".gitignore", "node_modules/\n"),
    { op: "remove", path: "t" },
    ...repository("t/r"),
    write("t/r/node_modules/a", "x\n"),
    write("t/work/x", "x\n"),
  ],
  "ignored itself, in the place of a tracked file": [
    write(".gitignore", "node_modules/\n"),
    { op: "remove", path: "t" },
    ...repository("t/node_modules"),
    write("t/work/x", "x\n"),
  ],
  "a tracked file in it": [
    write("sub/tracked", "x\n"),
    { op: "add", paths: ["sub/tracked"] },
    ...repository("sub"),
  ],
};

/** Compare the files left, not `status`: unlike Git, it lists what nested repositories hold. */
async function expectSameClean(
  ops: Op[],
  clean: Extract<Op, { op: "clean" }>,
  composition: EngineKind,
) {
  const world = await createWorld("init", composition);
  try {
    for (const op of ops) {
      expect((await world.applyKompjutr(op)).kind).toBe("clean");
      expect(world.applyGit(op).kind).toBe("clean");
    }
    expect((await world.applyKompjutr(clean)).kind).toBe("clean");
    expect(world.applyGit(clean).kind).toBe("clean");
    const left = world.engine.read().map(({ path }) => path);
    expect(left).toEqual(readDisk(world.mirror.dir, ".git").map(({ path }) => path));
  } finally {
    await world.dispose();
  }
}

describe("clean keeps another repository", () => {
  for (const directories of [true, false])
    it.each(Object.entries(SHAPES))(`%s, directories ${directories}`, async (_name, ops) => {
      for (const composition of ["local", "durable-object"] as const)
        await expectSameClean([...BASE, ...ops], { op: "clean", directories }, composition);
    });

  for (const directories of [true, false])
    it.each(["sub", "sub/", "sub/file", "sub/below", "sub/*", "*", "deep", "deep/repo/file"])(
      `named by the pathspec %s, directories ${directories}`,
      async (path) => {
        const ops = [...BASE, ...repository("sub"), ...repository("deep/repo")];
        const clean = { op: "clean" as const, directories, paths: [path] };
        for (const composition of ["local", "durable-object"] as const)
          await expectSameClean(ops, clean, composition);
      },
    );

  it("finds a repository without walking the rest of the worktree", async () => {
    const engine = createEngine("durable-object");
    await engine.git.init();
    const text = Buffer.from("x\n");
    for (const path of ["sub/.git", "sub/a.tmp", "build/a.tmp"]) engine.write(path, text, false);
    // Past the limit of the walk that `directories` needs.
    for (let file = 0; file < 31_000; file++) engine.write(`logs/${file}`, text, false);
    engine.write(".gitignore", Buffer.from("logs/*\n"), false);
    const paths = ["sub/a.tmp", "build/a.tmp", "logs"];
    expect(await engine.git.clean({ paths })).toEqual(["build/a.tmp"]);
    const before = engine.rowsReturned();
    expect(await engine.git.clean({ paths: ["sub/a.tmp"] })).toEqual([]);
    expect(engine.rowsReturned() - before).toBeLessThan(10_000);
    engine.dispose();
  }, 60_000);

  it.each(["durable-object", "local"] as const)(
    "never takes an entry named .git, %s",
    async (composition) => {
      const engine = createEngine(composition);
      await engine.git.init();
      engine.write(".git", Buffer.from("gitdir: elsewhere\n"), false);
      engine.write("sub/.git", Buffer.from("gitdir: elsewhere\n"), false);
      engine.write("sub/x", Buffer.from("x\n"), false);
      engine.write("y", Buffer.from("y\n"), false);
      expect(await engine.git.clean()).toEqual(["y"]);
      expect(await engine.git.clean({ directories: true })).toEqual([]);
      engine.dispose();
    },
  );
});
