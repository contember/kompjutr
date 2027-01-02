// A scratch index that loads a tree, adds the whole worktree and writes the result
// without storing index rows, and every use that makes it store them.

import { afterEach, describe, expect, it } from "vitest";
import { serializeTree } from "../packages/git/src/common/objects.js";
import { Repository } from "../packages/git/src/ops/repository/repository.js";
import { SqliteGitDatabase } from "../packages/git/src/store/index.js";
import { sharedRepoStoreMutations } from "../packages/git/src/store/repository/shared.js";
import { createEngine, type Engine } from "./helpers/differential/engine.js";
import type { Op } from "./helpers/differential/ops.js";
import { expectAgreement } from "./helpers/differential/run.js";
import { createWorld } from "./helpers/differential/world.js";
import { blobObject, packOf, treeObject } from "./helpers/fetch-pack.js";
import { slices } from "./helpers/git.js";

const write = (path: string, text: string): Op => ({ op: "write", path, content: { text } });
const SNAPSHOT: Op[] = [
  { op: "snapshot", name: "head", ref: "HEAD" },
  { op: "snapshot", name: "older", ref: "HEAD~1" },
  { op: "snapshot", name: "tracked", ref: "HEAD", update: true },
];
const BASE: Op[] = [
  write("a.txt", "a\n"),
  write("dir/x.txt", "x\n"),
  write("dir/sub/y.txt", "y\n"),
  write("gone/only.txt", "o\n"),
  { op: "addAll" },
  { op: "commit", message: "one" },
  write("dir/x.txt", "x2\n"),
  write("new.txt", "n\n"),
  { op: "addAll" },
  { op: "commit", message: "two" },
];

const engines: Engine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) engine.dispose();
});

async function repository(files: number): Promise<Engine> {
  const engine = createEngine("durable-object");
  engines.push(engine);
  await engine.git.init();
  for (let at = 0; at < files; at++) {
    engine.write(`d${at % 40}/f${at}.txt`, Buffer.from(`${at}\n`), false);
  }
  await engine.git.add({ paths: [], all: true });
  await engine.git.commit({ message: "one" });
  engine.write("d1/f1.txt", Buffer.from("changed\n"), false);
  return engine;
}

const scratchRows = (engine: Engine): unknown =>
  engine.database.scalar("SELECT count(*) FROM git_scratch_index_entries");

describe("scratch index session", () => {
  it.each<[string, Op[]]>([
    ["nothing changed", []],
    [
      "an edit, a new file and a removal",
      [write("a.txt", "a2\n"), write("dir/sub/new/z.txt", "z\n"), { op: "remove", path: "gone" }],
    ],
    ["a file where a directory was", [{ op: "remove", path: "dir" }, write("dir", "f\n")]],
    [
      "a directory where a file was",
      [{ op: "remove", path: "a.txt" }, write("a.txt/inner", "i\n")],
    ],
    [
      "a symlink and a mode",
      [
        { op: "symlink", path: "a.txt", target: "new.txt" },
        { op: "write", path: "new.txt", content: { text: "n\n" }, executable: true },
      ],
    ],
    [
      "ignored files, one of them tracked",
      [
        write(".gitignore", "*.log\nx.txt\n"),
        write("dir/run.log", "log\n"),
        write("dir/x.txt", "x3\n"),
      ],
    ],
    [
      "staged changes the worktree no longer has",
      [write("a.txt", "staged\n"), { op: "addAll" }, write("a.txt", "a\n")],
    ],
    ["a path dropped from the index only", [{ op: "rm", paths: ["a.txt"], cached: true }]],
    // A status seals the tracker again, which a new `.gitignore` unseals.
  ])("writes git's tree over %s", async (_name, change) => {
    await expectAgreement({
      start: "init",
      ops: [...BASE, ...change, { op: "status" }, ...SNAPSHOT],
    });
  });

  it.each<[string, Op[]]>([
    ["nothing changed", []],
    ["an edit beside them", [write("README.md", "edited\n"), write("libs/new.txt", "n\n")]],
    ["content in a submodule", [write("sub/inner.txt", "i\n"), write("a.txt", "a\n")]],
    ["a file in its own place", [write("sub", "file\n")]],
    ["a submodule out of the index", [{ op: "rm", paths: ["sub"], cached: true }]],
  ])("keeps the submodules of git's tree over %s", async (_name, change) => {
    await expectAgreement({ start: "clone-gitlinks", ops: [...change, ...SNAPSHOT] });
  });

  it("stores no index row for a snapshot and reads only what changed", async () => {
    const cost = async (files: number): Promise<number> => {
      const engine = await repository(files);
      await engine.git.status();
      const before = engine.rowsReturned();
      await engine.git.withScratchIndex({ name: "s" }, (index) => {
        index.readTree({ tree: "HEAD" });
        index.add({ paths: [], all: true });
        index.writeTree();
        expect(scratchRows(engine)).toBe(0);
      });
      return engine.rowsReturned() - before;
    };
    const small = await cost(400);
    // The edited directory itself is ten times larger: 10 against 100 entries.
    expect(await cost(4_000)).toBeLessThan(small + 500);
  });

  it.each(["file", "symlink"])(
    "stores no index row where a %s replaces a directory",
    async (kind) => {
      const engine = await repository(400);
      engine.remove("d2");
      if (kind === "file") engine.write("d2", Buffer.from("f\n"), false);
      else engine.symlink("d2", "d1");
      await engine.git.status();
      const tree = await engine.git.withScratchIndex({ name: "s" }, (index) => {
        index.readTree({ tree: "HEAD" });
        index.add({ paths: [], all: true });
        const written = index.writeTree();
        expect(scratchRows(engine)).toBe(0);
        return written;
      });
      await engine.git.add({ paths: [], all: true });
      await engine.git.commit({ message: "two" });
      const [head] = await engine.git.log({ depth: 1 });
      expect(head?.tree).toBe(tree);
    },
  );

  it("restarts the grace period of HEAD's tree and stores no index row", async () => {
    const engine = await repository(50);
    await engine.git.add({ paths: [], all: true });
    await engine.git.commit({ message: "two" });
    await engine.git.status();
    const head = await engine.git.revParse({ ref: "HEAD^{tree}" });
    const candidates = (): unknown =>
      engine.database.scalar("SELECT count(*) FROM git_loose_gc_candidates WHERE oid = ?", head);
    engine.database.run(
      `INSERT INTO git_loose_gc_candidates (repo_id, oid, unreachable_since_ms)
       SELECT repo_id, oid, 0 FROM git_objects WHERE oid = ?`,
      head,
    );
    expect(candidates()).toBe(1);
    await engine.git.withScratchIndex({ name: "s" }, (index) => {
      index.readTree({ tree: "HEAD" });
      index.add({ paths: [], all: true });
      expect(index.writeTree()).toBe(head);
      expect(scratchRows(engine)).toBe(0);
    });
    expect(candidates()).toBe(0);
  });

  it.each([
    ["subtree", "HEAD:d1"],
    ["blob", "HEAD:d1/f1.txt"],
  ])("restarts the grace period of a %s HEAD's tree names, and of nothing else", async (_, ref) => {
    const engine = await repository(50);
    await engine.git.add({ paths: [], all: true });
    await engine.git.commit({ message: "two" });
    await engine.git.status();
    const reused = await engine.git.revParse({ ref });
    const candidates = (): unknown =>
      engine.database.scalar("SELECT count(*) FROM git_loose_gc_candidates WHERE oid = ?", reused);
    engine.database.run(
      `INSERT INTO git_loose_gc_candidates (repo_id, oid, unreachable_since_ms)
       SELECT repo_id, oid, 0 FROM git_objects WHERE oid = ?`,
      reused,
    );
    const loose = await engine.git.hashObject({ content: Buffer.from("loose\n"), write: true });
    engine.database.run(
      `INSERT OR IGNORE INTO git_loose_gc_candidates (repo_id, oid, unreachable_since_ms)
         SELECT repo_id, oid, 0 FROM git_objects WHERE oid = ?`,
      loose,
    );
    expect(candidates()).toBe(1);
    await engine.git.withScratchIndex({ name: "s" }, (index) => {
      index.readTree({ tree: "HEAD" });
      index.add({ paths: [], all: true });
      index.writeTree();
      expect(scratchRows(engine)).toBe(0);
    });
    expect(candidates()).toBe(0);
    expect(engine.database.scalar("SELECT oid FROM git_loose_gc_candidates")).toBe(loose);
  });

  it("restarts the grace period of a pack that holds part of a loose tree", async () => {
    const engine = await repository(1);
    const database = new SqliteGitDatabase(engine.database);
    const store = database.openCheckout(database.findCheckout("/") ?? expect.fail("no checkout"));
    const file = blobObject("packed\n");
    const below = treeObject([{ mode: "100644", name: "f", oid: file.oid }]);
    const named = await store.packs.ingest(slices(packOf([file, below]), 1024));
    const unread = treeObject([{ mode: "100644", name: "g", oid: file.oid }]);
    const other = await store.packs.ingest(slices(packOf([blobObject("other\n"), unread]), 1024));
    const root = store.write("tree", serializeTree([{ mode: "40000", name: "d", oid: below.oid }]));
    for (const pack of [named, other]) {
      engine.database.run(
        `INSERT INTO git_pack_gc_candidates (repo_id, pack_id, unreachable_since_ms)
         VALUES (?, ?, 0)`,
        store.repoId,
        pack.packId,
      );
    }
    const objects = sharedRepoStoreMutations(store.shared).objectTableOwned();
    // A pack's tree is not projected until it is read, so what it names is unknown.
    expect(objects.freshenTree(unread.oid)).toBe(false);
    expect(objects.freshenTree(root)).toBe(true);
    expect(engine.database.all("SELECT pack_id FROM git_pack_gc_candidates")).toEqual([
      { pack_id: other.packId },
    ]);
  });

  it("leaves a tree that is not HEAD's to the full write", async () => {
    const engine = await repository(50);
    await engine.git.status();
    const snapshot = (tree: string): Promise<string> =>
      engine.git.withScratchIndex({ name: "s" }, (index) => {
        index.readTree({ tree });
        index.add({ paths: [], all: true });
        return index.writeTree();
      });
    const older = engine.database.scalar<number>("SELECT max(rowid) FROM git_objects");
    const detached = await snapshot("HEAD");
    const candidates = (): unknown =>
      engine.database.scalar("SELECT count(*) FROM git_loose_gc_candidates");
    engine.database.run(
      `INSERT INTO git_loose_gc_candidates (repo_id, oid, unreachable_since_ms)
       SELECT repo_id, oid, 0 FROM git_objects WHERE type = 'tree' AND rowid > ?`,
      older,
    );
    // The snapshot's own root and its `d1`.
    expect(candidates()).toBe(2);
    expect(await snapshot(detached)).toBe(detached);
    expect(candidates()).toBe(0);

    const database = new SqliteGitDatabase(engine.database);
    const checkout = database.findCheckout("/") ?? expect.fail("no checkout");
    const missing = new Repository(database.openCheckout(checkout)).store.write(
      "tree",
      serializeTree([{ mode: "100644", name: "a", oid: "1".repeat(40) }]),
    );
    await expect(
      engine.git.withScratchIndex({ name: "s" }, (index) => {
        index.readTree({ tree: missing });
        return index.writeTree();
      }),
    ).rejects.toMatchObject({ code: "ENOTFOUND" });
  });

  it.each([
    ["alone in its directory", false, 1],
    ["beside a file", true, 1],
    ["alone in its directory, rows stored", false, 2],
    ["beside a file, rows stored", true, 2],
  ])("drops a submodule below a new file: %s", async (_name, sibling, adds) => {
    const world = await createWorld("clone-gitlinks", "durable-object");
    try {
      const { engine } = world;
      if (sibling) {
        engine.write("libs/n", Buffer.from("n\n"), false);
        await engine.git.add({ paths: [], all: true });
        await engine.git.commit({ message: "n" });
        engine.remove("libs/n");
        engine.remove("libs");
      }
      await engine.git.status();
      engine.write("libs", Buffer.from("file\n"), false);
      const snapshot = await engine.git.withScratchIndex({ name: "a" }, (index) => {
        index.readTree({ tree: "HEAD" });
        for (let add = 0; add < adds; add++) index.add({ paths: [], all: true });
        return index.writeTree();
      });
      await engine.git.add({ paths: [], all: true });
      expect(await engine.git.lsFiles()).not.toContain("libs/dep");
      expect(snapshot).toBe(await engine.git.writeTree());
    } finally {
      await world.dispose();
    }
  });

  it("gives the same tree once the rows are stored", async () => {
    const engine = await repository(400);
    engine.write("d2/new.txt", Buffer.from("new\n"), false);
    engine.remove("d3/f3.txt");
    const trees = await engine.git.withScratchIndex({ name: "s" }, (index) => {
      index.readTree({ tree: "HEAD" });
      index.add({ paths: [], all: true });
      const deferred = index.writeTree();
      // A second add needs the rows.
      index.add({ paths: ["d1"] });
      expect(scratchRows(engine)).toBe(400);
      const stored = index.writeTree();
      index.readTree({ tree: "HEAD" });
      const reloaded = index.writeTree();
      index.add({ paths: ["."] });
      const walked = index.writeTree();
      index.readTree({ empty: true });
      const empty = index.writeTree();
      return { deferred, stored, reloaded, walked, empty };
    });
    expect(trees.stored).toBe(trees.deferred);
    expect(trees.walked).toBe(trees.deferred);
    expect(trees.reloaded).toBe(await engine.git.revParse({ ref: "HEAD^{tree}" }));
    expect(trees.empty).toBe("4b825dc642cb6eb9a060e54bf8d69288fbee4904");
  });
});
