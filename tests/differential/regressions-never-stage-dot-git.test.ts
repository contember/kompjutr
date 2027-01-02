// A real `.git` in the worktree belongs to another tool: it is never listed or staged, and
// `add` refuses the repository that holds it. Git would stage a submodule link there.

import { describe, expect, it, vi } from "vitest";
import { comparePaths } from "../../packages/git/src/common/paths.js";
import { createEngine, type Engine, type EngineKind } from "../helpers/differential/engine.js";
import type { Op } from "../helpers/differential/ops.js";
import { expectAgreement } from "../helpers/differential/run.js";

const ENGINES: EngineKind[] = ["local", "durable-object"];
const text = Buffer.from("x\n");

function write(engine: Engine, ...paths: string[]): void {
  for (const path of paths) engine.write(path, text, false);
}

function writeRepository(engine: Engine, path: string): void {
  write(engine, `${path}/!first`, `${path}/.git/HEAD`, `${path}/.git/objects/info/x`);
  write(engine, `${path}/below/file.ts`, `${path}/file`);
}

/** One commit of `t` and `d/t`; `sealed` lets the Durable Object take its sparse paths. */
async function start(kind: EngineKind, sealed: boolean): Promise<Engine> {
  const engine = createEngine(kind);
  await engine.git.init();
  write(engine, "t", "d/t");
  await engine.git.add({ paths: [], all: true });
  await engine.git.commit({ message: "one" });
  if (sealed) await engine.git.status();
  return engine;
}

describe.each(ENGINES)("an entry named .git, %s", (kind) => {
  for (const sealed of [true, false]) {
    it(`is never listed, tracker sealed ${sealed}`, async () => {
      const engine = await start(kind, sealed);
      write(engine, ".git/HEAD", ".git/objects/x", ".gitx", "d/.git/HEAD", "new/file");
      const paths = async (untrackedFiles: "normal" | "all") =>
        (await engine.git.status({ untrackedFiles })).map(({ path }) => path);
      expect(await paths("all")).toEqual([".gitx", "new/file"]);
      expect(await paths("normal")).toEqual([".gitx", "new/"]);
      expect(await engine.git.lsFiles({ others: true })).toEqual([".gitx", "new/file"]);
      engine.dispose();
    });

    it(`is never staged, tracker sealed ${sealed}`, async () => {
      for (const add of [
        { paths: [], all: true },
        { paths: ["."] },
        { paths: ["."], force: true },
        { paths: [".git", ".git/HEAD", "d/.git", "d/.git/HEAD", "new"] },
        { paths: ["*"] },
      ]) {
        const engine = await start(kind, sealed);
        write(engine, ".git/HEAD", ".git/objects/x", "d/.git/HEAD", "new/file");
        await engine.git.add(add);
        expect(await engine.git.lsFiles()).toEqual(["d/t", "new/file", "t"]);
        engine.dispose();
      }
    });

    it.each([
      { paths: [], all: true },
      { paths: ["."] },
      { paths: ["."], force: true },
      { paths: ["sub"] },
      { paths: ["sub/"] },
      { paths: ["t", "sub/file"] },
      { paths: ["sub/below"] },
      { paths: ["sub/below/file.ts"], force: true },
      { paths: ["*.ts"] },
      { paths: ["sub*"] },
    ])(`stops add %o of its directory, tracker sealed ${sealed}`, async (add) => {
      const engine = await start(kind, sealed);
      writeRepository(engine, "sub");
      engine.write("t", Buffer.from("changed\n"), false);
      await expect(engine.git.add(add)).rejects.toMatchObject({
        code: "ENESTEDREPO",
        message: expect.stringContaining("'sub'"),
      });
      // Nothing is half staged.
      expect(await engine.git.lsFiles()).toEqual(["d/t", "t"]);
      expect(await engine.git.status()).toMatchObject([
        { path: "t", index: " ", worktree: "M" },
        { path: "sub/", index: " ", worktree: "?" },
      ]);
      engine.dispose();
    });

    it(`does not stop an add beside it, tracker sealed ${sealed}`, async () => {
      for (const add of [
        { paths: [], all: true, trackedOnly: true },
        { paths: ["t"] },
        { paths: ["t", "sub/.git", "sub/.git/HEAD"] },
        { paths: ["t", "*.md"] },
      ]) {
        const engine = await start(kind, sealed);
        writeRepository(engine, "sub");
        write(engine, "a.md");
        await engine.git.add({ paths: ["a.md"] });
        engine.write("t", Buffer.from("changed\n"), false);
        await engine.git.add(add);
        expect(await engine.git.lsFiles()).toEqual(["a.md", "d/t", "t"]);
        expect((await engine.git.status()).map((row) => `${row.index}${row.worktree}`)).toEqual([
          "A ",
          "M ",
          " ?",
        ]);
        engine.dispose();
      }
    });

    it(`does not stop an add that ignores its directory, tracker sealed ${sealed}`, async () => {
      const engine = await start(kind, sealed);
      engine.write(".gitignore", Buffer.from("sub/\n"), false);
      writeRepository(engine, "sub");
      await engine.git.add({ paths: [], all: true });
      expect(await engine.git.lsFiles()).toEqual([".gitignore", "d/t", "t"]);
      await expect(engine.git.add({ paths: ["sub"], force: true })).rejects.toMatchObject({
        code: "ENESTEDREPO",
      });
      engine.dispose();
    });
  }

  it("counts when it is a file", async () => {
    const engine = await start(kind, true);
    engine.write("sub/.git", Buffer.from("gitdir: elsewhere\n"), false);
    write(engine, "sub/file");
    await expect(engine.git.add({ paths: [], all: true })).rejects.toMatchObject({
      code: "ENESTEDREPO",
    });
    engine.dispose();
  });

  it("stops the add of a repository that holds nothing else", async () => {
    const engine = await start(kind, true);
    write(engine, "sub/.git/HEAD");
    expect((await engine.git.status()).map(({ path }) => path)).toEqual(["sub/"]);
    await expect(engine.git.add({ paths: [], all: true })).rejects.toMatchObject({
      code: "ENESTEDREPO",
    });
    engine.dispose();
  });

  it("stays tracked where an earlier version staged it", async () => {
    const engine = await start(kind, false);
    writeRepository(engine, "sub");
    write(engine, "sub/.git/config");
    const rows: [from: string, to: string][] = [
      ["d/t", "sub/.git/HEAD"],
      ["t", "sub/file"],
    ];
    for (const [from, to] of rows)
      engine.database.run("UPDATE git_index SET path = ? WHERE path = ?", to, from);
    engine.reopen();
    engine.write("sub/.git/HEAD", Buffer.from("changed\n"), false);
    await engine.git.add({ paths: [], all: true });
    expect(await engine.git.lsFiles()).toEqual([
      "d/t",
      "sub/!first",
      "sub/.git/HEAD",
      "sub/below/file.ts",
      "sub/file",
      "t",
    ]);
    const changed = await engine.git.hashObject({ content: Buffer.from("changed\n") });
    expect(engine.database.scalar("SELECT oid FROM git_index WHERE path = 'sub/.git/HEAD'")).toBe(
      changed,
    );
    engine.dispose();
  });

  it("stops a glob that selects its directory and nothing else", async () => {
    for (const glob of ["*", "sub*", "*/*"]) {
      const engine = await start(kind, true);
      write(engine, "sub/.git/HEAD");
      await expect(engine.git.add({ paths: [glob] })).rejects.toMatchObject({
        code: "ENESTEDREPO",
      });
      engine.dispose();
    }
  });

  it("does not stop a glob that matches its name without the slash", async () => {
    const engine = await start(kind, true);
    writeRepository(engine, "sub");
    write(engine, "sun");
    await engine.git.add({ paths: ["su?"] });
    expect(await engine.git.lsFiles()).toEqual(["d/t", "sun", "t"]);
    engine.dispose();
  });

  it("stops an add of its exact name that is a glob too", async () => {
    for (const [name, other, repository = name] of [
      ["a*b", "a1b"],
      ["s?b", "sub"],
      ["[slug]", "s"],
      ["d//a*b", "d/a1b"],
      ["d/./a*b", "d/a1b"],
      ["[slug]", "s", "[slug]/x[1]"],
    ] as const) {
      const engine = await start(kind, true);
      writeRepository(engine, repository);
      write(engine, other);
      await expect(engine.git.add({ paths: [name] })).rejects.toMatchObject({
        code: "ENESTEDREPO",
      });
      expect(await engine.git.lsFiles()).toEqual(["d/t", "t"]);
      engine.dispose();
    }
  });

  it("is listed by its directory where .git is ignored", async () => {
    for (const rules of [".git\n", ".git/\n", "HEAD\n", ".git\nsub/*\n"]) {
      const engine = await start(kind, true);
      engine.write(".gitignore", Buffer.from(rules), false);
      write(engine, "sub/.git/HEAD", "sub/file");
      if (rules !== ".git\nsub/*\n") engine.remove("sub/file");
      const untracked = async () => (await engine.git.status()).map(({ path }) => path);
      expect(await untracked()).toEqual([".gitignore", "sub/"]);
      expect(await untracked()).toEqual([".gitignore", "sub/"]);
      engine.dispose();
    }
  });

  it("stops the command line with exit code 128", async () => {
    const engine = await start(kind, true);
    writeRepository(engine, "sub");
    for (const path of ["-A", ".", "sub", "sub/file"]) {
      const result = await engine.git.runCli({ argv: ["add", path], cwd: "/" });
      expect(result).toMatchObject({ exitCode: 128, stdout: "" });
      expect(result.stderr).toMatch(/^fatal: 'sub' is another Git repository/);
    }
    engine.dispose();
  });

  const capture = (engine: Engine, add: { paths: string[]; all?: boolean }): Promise<string> =>
    engine.git.withScratchIndex({ name: "scratch" }, (index) => {
      index.readTree({ tree: "HEAD" });
      index.add(add);
      return index.writeTree();
    });
  const captures = [{ paths: [], all: true }, { paths: ["."], all: true }, { paths: ["."] }];

  it("stops an add into a scratch index", async () => {
    for (const add of captures) {
      const engine = await start(kind, true);
      writeRepository(engine, "sub");
      await expect(capture(engine, add)).rejects.toMatchObject({ code: "ENESTEDREPO" });
      engine.dispose();
      const odd = await start(kind, true);
      write(odd, "sub/.git/HEAD/x", "sub/file");
      await expect(capture(odd, add)).rejects.toMatchObject({ code: "ENESTEDREPO" });
      odd.dispose();
    }
  });

  it("is left out of a tree written through a scratch index", async () => {
    for (const add of captures) {
      const engine = await start(kind, true);
      engine.write(".gitignore", Buffer.from("sub/\n"), false);
      writeRepository(engine, "sub");
      write(engine, ".git/HEAD", ".git/config", "d/.git/config", "new");
      const tree = await capture(engine, add);
      const files = await engine.git.lsTree({ ref: tree, recursive: true });
      expect(files.map(({ path }) => path)).toEqual([".gitignore", "d/t", "new", "t"]);
      engine.dispose();
    }
  });
});

// The Durable Object builds such a tree from the changed paths and stores no scratch rows.
it.each<[string, string, string[], boolean, string[]]>([
  ["at the root", "", [".git/HEAD"], false, ["new"]],
  ["of an ignored repository", "sub/\n", ["sub/.git/HEAD", "sub/file"], false, ["new"]],
  ["in a tracked directory", "", ["d/.git/HEAD", "d/file"], false, ["d/file", "new"]],
  ["without a HEAD", "", ["sub/.git/config", "sub/file"], false, ["new", "sub/file"]],
  ["beside tracked files only", "", ["sub/.git/HEAD", "sub/file"], true, []],
])("keeps the fast snapshot with a .git %s", async (_name, rules, files, trackedOnly, added) => {
  const engine = await start("durable-object", false);
  engine.write(".gitignore", Buffer.from(rules), false);
  await engine.git.add({ paths: [".gitignore"] });
  await engine.git.commit({ message: "rules" });
  await engine.git.status();
  write(engine, ...files, "new");
  const [tree, rows] = await engine.git.withScratchIndex({ name: "scratch" }, (index) => {
    index.readTree({ tree: "HEAD" });
    index.add({ paths: [], all: true, trackedOnly });
    const written = index.writeTree();
    return [written, engine.database.scalar("SELECT count(*) FROM git_scratch_index_entries")];
  });
  expect(rows).toBe(0);
  const paths = (await engine.git.lsTree({ ref: tree, recursive: true })).map(({ path }) => path);
  expect(paths).toEqual([".gitignore", "d/t", ...added, "t"].sort(comparePaths));
  engine.dispose();
});

it.each([
  ["snapshot", false],
  ["snapshot", true],
  ["add", false],
  ["add", true],
])("does not look into a repository it skips: %s, trackedOnly %s", async (kind, trackedOnly) => {
  const engine = await start("durable-object", false);
  engine.write(".gitignore", Buffer.from(trackedOnly ? "" : "vendor/\n"), false);
  await engine.git.add({ paths: [".gitignore"] });
  await engine.git.commit({ message: "rules" });
  write(engine, ...Array.from({ length: 30 }, (_, at) => `vendor/r${at}/.git/HEAD`));
  await engine.git.status();
  const stat = vi.spyOn(engine.worktree, "stat");
  const options = { paths: [], all: true, trackedOnly };
  if (kind === "add") await engine.git.add(options);
  else {
    await engine.git.withScratchIndex({ name: "scratch" }, (index) => {
      index.readTree({ tree: "HEAD" });
      index.add(options);
    });
  }
  expect(stat.mock.calls.filter(([path]) => path.includes("vendor/"))).toEqual([]);
  engine.dispose();
});

it("looks for repositories above new files in one lookup", async () => {
  const engine = await start("durable-object", true);
  const paths = Array.from({ length: 300 }, (_, at) => `n${at}/a/file`);
  write(engine, ...paths);
  const stat = vi.spyOn(engine.worktree, "stat");
  await engine.git.add({ paths });
  expect(stat.mock.calls.length).toBeLessThan(10);
  expect((await engine.git.lsFiles()).length).toBe(302);
  engine.dispose();
});

it("reads less of a .git at the root when it is ignored", async () => {
  const entriesRead = async (rules: string): Promise<number> => {
    const engine = await start("local", true);
    engine.write(".gitignore", Buffer.from(rules), false);
    write(engine, ".git/HEAD", ".git/objects/x");
    let read = 0;
    const scan = engine.worktree.scanStream.bind(engine.worktree);
    vi.spyOn(engine.worktree, "scanStream").mockImplementation(function* (...args) {
      for (const entry of scan(...args)) {
        if (entry.path.includes("/.git/")) read++;
        yield entry;
      }
    });
    expect((await engine.git.status()).map(({ path }) => path)).toEqual([".gitignore"]);
    engine.dispose();
    return read;
  };
  expect(await entriesRead(".git\n")).toBeLessThan(await entriesRead("other\n"));
});

describe("as in Git", () => {
  const op = (path: string): Op => ({ op: "write", path, content: { text: "x\n" } });
  for (const engine of ENGINES) {
    it.each([
      { op: "addAll" },
      { op: "add", paths: ["sub"] },
      { op: "add", paths: ["sub/file"] },
    ] satisfies Op[])(`a .git without a HEAD makes no repository, ${engine}, %o`, async (add) => {
      await expectAgreement({
        start: "init",
        engine,
        ops: [op("t"), op("sub/.git/config"), op("sub/file"), add],
      });
    });

    it.each([
      { op: "addAll" },
      { op: "add", paths: ["sub"] },
      { op: "add", paths: ["sub/file"] },
    ] satisfies Op[])(`tracked files make it no repository, ${engine}, %o`, async (add) => {
      await expectAgreement({
        start: "init",
        engine,
        ops: [
          op("sub/tracked"),
          { op: "addAll" },
          op("sub/.git/HEAD"),
          op("sub/.git/refs/x"),
          op("sub/.git/objects/x"),
          op("sub/file"),
          add,
        ],
      });
    });
  }
});
