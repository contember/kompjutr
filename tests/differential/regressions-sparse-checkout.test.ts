// Checkout, hard reset, path restore and fast-forward that touch only the paths the
// index tracker names. The local composition has no tracker and plays the full walk.

import { describe, expect, it } from "vitest";
import { GitError } from "../../packages/git/src/common/errors.js";
import { SqliteGitDatabase } from "../../packages/git/src/store/index.js";
import { createEngine } from "../helpers/differential/engine.js";
import type { Op } from "../helpers/differential/ops.js";
import { expectAgreement } from "../helpers/differential/run.js";

const write = (path: string, text: string): Op => ({ op: "write", path, content: { text } });

/** `main` holds two commits; `topic` stays at the first. */
const HISTORY: Op[] = [
  write("a.txt", "a\n"),
  write("dir/x.txt", "x\n"),
  write("dir/y.txt", "y\n"),
  write("keep.txt", "keep\n"),
  { op: "addAll" },
  { op: "commit", message: "one" },
  { op: "branch", name: "topic" },
  write("a.txt", "a2\n"),
  write("dir/new.txt", "new\n"),
  { op: "remove", path: "dir/y.txt" },
  { op: "addAll" },
  { op: "commit", message: "two" },
];

const LOCAL: Record<string, Op[]> = {
  "no local change": [],
  "an edit the switch does not reach": [write("keep.txt", "edited\n")],
  "an edit the switch reaches": [write("a.txt", "edited\n")],
  "a staged edit and a staged new file": [
    write("keep.txt", "staged\n"),
    write("added.txt", "added\n"),
    { op: "addAll" },
  ],
  "a staged removal": [{ op: "rm", paths: ["keep.txt"] }],
  "a removed file": [{ op: "remove", path: "dir/x.txt" }],
  "an untracked file": [write("loose.txt", "loose\n")],
  "an untracked file where the switch writes": [write("dir/y.txt", "mine\n")],
  "a file where the switch needs a directory": [{ op: "remove", path: "dir" }, write("dir", "f\n")],
  "a directory where a tracked file was": [
    { op: "remove", path: "keep.txt" },
    write("keep.txt/inner", "i\n"),
  ],
  "a symlink where a tracked file was": [{ op: "symlink", path: "keep.txt", target: "a.txt" }],
  "a changed mode": [
    { op: "write", path: "keep.txt", content: { text: "keep\n" }, executable: true },
  ],
  "an ignored file where the switch writes": [
    write(".gitignore", "y.txt\n"),
    { op: "addAll" },
    { op: "commit", message: "ignore" },
    write("dir/y.txt", "ignored\n"),
  ],
};

const COMMANDS: Record<string, Op[]> = {
  "checkout topic": [{ op: "checkout", ref: "topic" }],
  "checkout --force topic": [{ op: "checkout", ref: "topic", force: true }],
  "reset --hard": [{ op: "reset", hard: true }],
  "reset --hard topic": [{ op: "reset", ref: "topic", hard: true }],
  "checkout HEAD -- dir keep.txt": [
    { op: "checkoutPaths", ref: "HEAD", paths: ["dir/x.txt"] },
    { op: "checkoutPaths", ref: "HEAD", paths: ["keep.txt"] },
  ],
  "checkout topic -- dir": [{ op: "checkoutPaths", ref: "topic", paths: ["dir/x.txt", "a.txt"] }],
};

describe("differential regressions: sparse checkout after writes", () => {
  describe.each(Object.entries(COMMANDS))("%s", (_command, command) => {
    it.each(Object.entries(LOCAL))("over %s", async (_change, change) => {
      // The commands repeat, so the second run starts from the marks the first one left.
      await expectAgreement({
        start: "init",
        ops: [...HISTORY, ...change, ...command, write("a.txt", "again\n"), ...command],
      });
    });
  });

  it.each(Object.entries(LOCAL).filter(([name]) => !name.startsWith("an ignored")))(
    "fast-forwards over %s",
    async (_change, change) => {
      await expectAgreement({
        start: "init",
        ops: [
          ...HISTORY,
          { op: "checkout", ref: "topic" },
          ...change,
          { op: "merge", theirs: "main", message: "m", mode: "ff-only" },
        ],
      });
    },
  );

  it("leaves a path checkout untouched when one pathspec names nothing", async () => {
    for (const other of ["a.txt ", " a.txt", "missing", "a.txt/", "a.txt/x"]) {
      await expectAgreement({
        start: "init",
        ops: [
          ...HISTORY,
          write("a.txt", "edited\n"),
          { op: "checkoutPaths", ref: "HEAD", paths: ["a.txt", other] },
        ],
      });
    }
  });

  it("restores a gitlink whose commit is not stored", async () => {
    const engine = createEngine("durable-object");
    try {
      const { git } = engine;
      await git.init();
      engine.write("a.txt", Buffer.from("a\n"), false);
      await git.add({ paths: [], all: true });
      const store = new SqliteGitDatabase(engine.database).openCheckout(
        new SqliteGitDatabase(engine.database).findCheckout("/") ?? expect.fail("no checkout"),
      );
      const oid = "1".repeat(40);
      store.indexPut({
        path: "vendor",
        stage: 0,
        mode: 0o160000,
        oid,
        size: null,
        mtime: null,
        ino: null,
      });
      await git.commit({ message: "gitlink" });
      await git.checkout({ ref: "HEAD", paths: ["vendor"] });
      await git.checkout({ ref: "HEAD", paths: ["a.txt"] });
    } finally {
      engine.dispose();
    }
  });

  it("does not trust the marks of a reseal that failed", async () => {
    const engine = createEngine("durable-object");
    try {
      const { git, database } = engine;
      const edit = async (text: string): Promise<void> => {
        engine.write("a.txt", Buffer.from(text), false);
        await git.add({ paths: [], all: true });
      };
      await git.init();
      await edit("one\n");
      await git.commit({ message: "one" });
      await git.branch({ name: "old" });
      await edit("two\n");
      await git.commit({ message: "two" });
      await git.status();
      engine.write("loose.txt", Buffer.from("loose\n"), false);
      const run = database.run.bind(database);
      let failures = 0;
      database.run = (query, ...bindings) => {
        if (failures === 0 && /INSERT INTO git_index_dirty/.test(query)) {
          failures++;
          throw new GitError("E2BIG", "injected reseal failure");
        }
        return run(query, ...bindings);
      };
      const reset = await git.runCli({ argv: ["reset", "--hard", "old"], cwd: "/" });
      expect(failures).toBe(1);
      expect(reset.exitCode).toBe(0);
      const file = engine.read().find(({ path }) => path === "a.txt");
      expect(file?.content).toBe(Buffer.from("one\n").toString("hex"));
      const status = await git.runCli({ argv: ["status", "--porcelain"], cwd: "/" });
      expect(status.stdout).toBe("?? loose.txt\n");
    } finally {
      engine.dispose();
    }
  });

  it("refuses a fast-forward over the files of a nested repository", async () => {
    for (const incoming of ["nested", "nested/x.txt"]) {
      const engine = createEngine("durable-object");
      try {
        const { git } = engine;
        const commit = async (path: string, message: string): Promise<void> => {
          engine.write(path, Buffer.from("tracked\n"), false);
          await git.add({ paths: [], all: true });
          await git.commit({ message });
        };
        await git.init();
        await commit("a.txt", "one");
        await git.branch({ name: "topic" });
        await commit(incoming, "two");
        await git.checkout({ ref: "topic" });
        await git.rm({ paths: ["a.txt"], force: true });
        await git.init({ dir: "/nested" });
        // An initial checkout seals the outer tracker with the nested root registered.
        await git.checkout({ ref: "topic" });
        engine.write("nested/x.txt", Buffer.from("mine\n"), false);
        engine.write("nested/wip.txt", Buffer.from("wip\n"), false);
        const before = engine.read();
        await expect(
          git.merge({ theirs: "main", message: "m", fastForwardOnly: true }),
        ).rejects.toMatchObject({ code: "ECHECKOUTFAIL" });
        expect(engine.read()).toEqual(before);
      } finally {
        engine.dispose();
      }
    }
  });

  it("leaves a nested repository's files to it in a typed checkout and hard reset", async () => {
    const engine = createEngine("durable-object");
    try {
      const { git } = engine;
      const nested = (): unknown =>
        engine.read().find(({ path }) => path === "nested/x.txt")?.content;
      const commit = async (text: string): Promise<void> => {
        engine.write("nested/x.txt", Buffer.from(text), false);
        await git.add({ paths: [], all: true });
        await git.commit({ message: text });
      };
      await git.init();
      await commit("one\n");
      await git.branch({ name: "topic" });
      await commit("two\n");
      await git.init({ dir: "/nested" });
      engine.write("nested/x.txt", Buffer.from("mine\n"), false);
      const mine = nested();
      await git.reset({ hard: true });
      expect(nested()).toEqual(mine);
      await expect(git.checkout({ ref: "topic", force: true })).rejects.toThrow(
        "foreign checkout path",
      );
      expect(nested()).toEqual(mine);
    } finally {
      engine.dispose();
    }
  });

  it("writes the whole tree when the index was never filled", async () => {
    for (const ref of ["main", "topic"]) {
      const engine = createEngine("durable-object");
      try {
        const { git } = engine;
        const commit = async (path: string): Promise<void> => {
          engine.write(path, Buffer.from(`${path}\n`), false);
          await git.add({ paths: [], all: true });
          await git.commit({ message: path });
        };
        await git.init();
        await commit("a.txt");
        await git.branch({ name: "topic" });
        await commit("b.txt");
        // As after `init`, `fetch` and `branch main origin/main`.
        engine.remove("a.txt");
        engine.remove("b.txt");
        engine.database.run("DELETE FROM git_index");
        engine.write("loose.txt", Buffer.from("loose\n"), false);
        await git.status();
        await git.checkout({ ref });
        const tracked = ref === "main" ? ["a.txt", "b.txt"] : ["a.txt"];
        expect(engine.read().map(({ path }) => path)).toEqual([...tracked, "loose.txt"]);
        const status = await git.runCli({ argv: ["status", "--porcelain"], cwd: "/" });
        expect(status.stdout).toBe("?? loose.txt\n");
      } finally {
        engine.dispose();
      }
    }
  });

  it("reads no more rows in a larger repository", async () => {
    const rows = async (files: number): Promise<Record<string, number>> => {
      const engine = createEngine("durable-object");
      try {
        const { git } = engine;
        const edit = (path: string, text: string): void =>
          engine.write(path, Buffer.from(text), false);
        await git.init();
        for (let at = 0; at < files; at++) edit(`d${at % 40}/f${at}.txt`, `${at}\n`);
        await git.add({ paths: [], all: true });
        await git.commit({ message: "one" });
        await git.branch({ name: "topic" });
        edit("d1/f1.txt", "changed\n");
        await git.add({ paths: [], all: true });
        await git.commit({ message: "two" });
        await git.status();
        const count: Record<string, number> = {};
        const measure = async (name: string, run: () => Promise<unknown>): Promise<void> => {
          const before = engine.rowsReturned();
          await run();
          count[name] = engine.rowsReturned() - before;
        };
        edit("d2/f2.txt", "local\n");
        await measure("restore", () => git.checkout({ ref: "HEAD", paths: ["d2/f2.txt"] }));
        edit("d2/f2.txt", "local\n");
        await measure("reset", () => git.reset({ hard: true }));
        edit("d3/f3.txt", "carried\n");
        await measure("switch", () => git.checkout({ ref: "topic" }));
        await measure("fast-forward", () => git.merge({ theirs: "main", fastForwardOnly: true }));
        expect(await git.status()).toHaveLength(1);
        return count;
      } finally {
        engine.dispose();
      }
    };
    const small = await rows(400);
    const large = await rows(4_000);
    for (const [name, count] of Object.entries(large)) {
      // The edited directories themselves are ten times larger: 10 against 100 entries.
      expect(count, name).toBeLessThan((small[name] ?? 0) + 1_500);
    }
  });
});
