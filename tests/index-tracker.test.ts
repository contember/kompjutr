import { describe, expect, it } from "vitest";
import { initializeFsSchema } from "../packages/do/src/fs/schema.js";
import {
  advanceIndexTrackerBaseline,
  INDEX_DIRTY,
  initializeIndexTracker,
  invalidateIndexTracker,
  iterateIndexTrackerDirty,
  readIndexTrackerState,
  resealIndexTracker,
  WORKTREE_DIRTY,
} from "../packages/git/src/do-fs/indexes/index-tracker.js";
import { initializeGitSchema } from "../packages/git/src/store/schema/schema.js";
import { TestDatabase } from "./helpers/db.js";

const TREE = "1".repeat(40);
const OTHER_TREE = "2".repeat(40);

function setup(initializeTracker = true): TestDatabase {
  const db = new TestDatabase();
  initializeFsSchema(db, () => 1);
  initializeGitSchema(db);
  if (initializeTracker) initializeIndexTracker(db);
  return db;
}

function addDirectory(db: TestDatabase, path: string, inode: number): void {
  const slash = path.lastIndexOf("/");
  const parent = slash === 0 ? "/" : path.slice(0, slash);
  db.run(
    `INSERT INTO fs_nodes (inode, type, mode, mtime, size, rev, nlink)
     VALUES (?, 'dir', 493, 1, 0, 0, 1)`,
    inode,
  );
  db.run("INSERT INTO fs_paths (path, parent, inode) VALUES (?, ?, ?)", path, parent, inode);
}

function addFile(db: TestDatabase, path: string, inode: number): void {
  const slash = path.lastIndexOf("/");
  const parent = slash === 0 ? "/" : path.slice(0, slash);
  db.run(
    `INSERT INTO fs_nodes (inode, type, mode, mtime, size, rev, nlink)
     VALUES (?, 'file', 420, 1, 0, 0, 1)`,
    inode,
  );
  db.run("INSERT INTO fs_paths (path, parent, inode) VALUES (?, ?, ?)", path, parent, inode);
}

function sharedId(checkoutId: number): number {
  return checkoutId + 100;
}

function addRepository(
  db: TestDatabase,
  checkoutId: number,
  root: string,
  inode = checkoutId + 10,
): void {
  if (root !== "/") addDirectory(db, root, inode);
  db.run("INSERT INTO git_repositories (id) VALUES (?)", sharedId(checkoutId));
  db.run(
    `INSERT INTO git_checkouts (id, repo_id, root, head, is_primary)
     VALUES (?, ?, ?, 'ref: refs/heads/main', 1)`,
    checkoutId,
    sharedId(checkoutId),
    root,
  );
}

function dirty(db: TestDatabase, checkoutId: number): Array<{ path: string; flags: number }> {
  return [...iterateIndexTrackerDirty(db, checkoutId, 2)];
}

function seal(db: TestDatabase, checkoutId: number): void {
  expect(resealIndexTracker(db, checkoutId, TREE, [])).toBe(true);
}

describe("index tracker", () => {
  it("initializes idempotently and backfills repositories as incomplete", () => {
    const db = setup(false);
    addRepository(db, 1, "/repo");

    initializeIndexTracker(db);
    initializeIndexTracker(db);

    expect(readIndexTrackerState(db, 1)).toEqual({ available: false });
    expect(db.scalar<number>("SELECT COUNT(*) FROM git_index_state")).toBe(1);
    expect(
      db.scalar<number>(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'index_tracker_%'",
      ),
    ).toBe(15);
  });

  it("replaces stale owned triggers transactionally and preserves current installs", () => {
    const db = setup();
    addRepository(db, 1, "/repo");
    seal(db, 1);
    db.run("DROP TRIGGER index_tracker_index_insert");
    db.run(`CREATE TRIGGER index_tracker_index_insert AFTER INSERT ON git_index BEGIN
      SELECT 1;
    END`);

    initializeIndexTracker(db);
    expect(readIndexTrackerState(db, 1)).toEqual({ available: false });
    const installed = db.scalar<string>(
      "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'index_tracker_index_insert'",
    );
    expect(installed).toContain("WHEN EXISTS (SELECT 1 FROM git_index_state WHERE complete = 1)");

    seal(db, 1);
    initializeIndexTracker(db);
    expect(readIndexTrackerState(db, 1)).toEqual({
      available: true,
      baselineTreeOid: TREE,
    });
  });

  it("reseals atomically and reads dirty rows in bounded keyset pages", () => {
    const db = setup();
    addRepository(db, 1, "/repo");
    const entries = [
      { path: "z", flags: WORKTREE_DIRTY },
      { path: "a", flags: INDEX_DIRTY },
      { path: "é", flags: INDEX_DIRTY | WORKTREE_DIRTY },
    ];

    expect(resealIndexTracker(db, 1, TREE, entries)).toBe(true);
    expect(readIndexTrackerState(db, 1)).toEqual({ available: true, baselineTreeOid: TREE });
    expect(dirty(db, 1)).toEqual([
      { path: "a", flags: INDEX_DIRTY },
      { path: "z", flags: WORKTREE_DIRTY },
      { path: "é", flags: INDEX_DIRTY | WORKTREE_DIRTY },
    ]);

    invalidateIndexTracker(db, 1);
    expect(readIndexTrackerState(db, 1)).toEqual({ available: false });
    expect(dirty(db, 1)).toHaveLength(3);
  });

  it("reseals by writing only the marks and the baseline that differ", () => {
    const db = setup();
    addRepository(db, 1, "/repo");
    addRepository(db, 2, "/other");
    const name = (at: number): string => `p/${at.toString().padStart(5, "0")}`;
    const before = Array.from({ length: 3_500 }, (_, at) => ({
      path: name(at),
      flags: WORKTREE_DIRTY,
    }));
    expect(resealIndexTracker(db, 1, TREE, before)).toBe(true);
    expect(resealIndexTracker(db, 2, TREE, before)).toBe(true);
    const written = (reseal: () => void): number => {
      const total = (): number => db.scalar<number>("SELECT total_changes()") ?? Number.NaN;
      const start = total();
      reseal();
      return total() - start;
    };
    const epoch = (): number | undefined =>
      db.scalar<number>(
        "SELECT root_epoch FROM git_maintenance_control WHERE repo_id = ?",
        sharedId(1),
      );
    const sealed = epoch();

    expect(
      written(() => expect(resealIndexTracker(db, 1, TREE, before.toReversed())).toBe(true)),
    ).toBe(0);

    // Every third mark goes, every third changes, and as many new ones come.
    const after = before.flatMap(({ path, flags }, at) => {
      if (at % 3 === 0) return [{ path: `${path}-new`, flags: INDEX_DIRTY }];
      return [{ path, flags: at % 3 === 1 ? INDEX_DIRTY : flags }];
    });
    const changed = Math.ceil(3_500 / 3) * 2 + Math.ceil(3_499 / 3);
    expect(written(() => expect(resealIndexTracker(db, 1, TREE, after)).toBe(true))).toBe(changed);
    expect([...iterateIndexTrackerDirty(db, 1)]).toEqual(after);
    expect([...iterateIndexTrackerDirty(db, 2)]).toEqual(before);
    // Marks hold no object, so a maintenance run in progress is not restarted.
    expect(epoch()).toBe(sealed);

    expect(written(() => expect(resealIndexTracker(db, 1, OTHER_TREE, after)).toBe(true))).toBe(2);
    expect(readIndexTrackerState(db, 1)).toEqual({ available: true, baselineTreeOid: OTHER_TREE });
    expect(epoch()).toBe((sealed ?? 0) + 1);
  });

  it("bounds every binding and seeks to each page when it replaces long marks", () => {
    const db = setup();
    addRepository(db, 1, "/repo");
    const long = (prefix: string) =>
      Array.from({ length: 1_000 }, (_, at) => ({
        path: `${prefix}/${at.toString().padStart(4, "0")}/${"x".repeat(2_500)}`,
        flags: WORKTREE_DIRTY,
      }));
    expect(resealIndexTracker(db, 1, TREE, long("old"))).toBe(true);
    let largest = 0;
    let pageQuery = "";
    const note = (query: string, bindings: unknown[]): void => {
      if (query.includes("SELECT path, flags")) pageQuery = query;
      for (const value of bindings) {
        if (typeof value === "string") largest = Math.max(largest, value.length);
      }
    };
    const run = db.run.bind(db);
    db.run = (query, ...bindings) => {
      note(query, bindings);
      run(query, ...bindings);
    };
    const iterate = db.iterate.bind(db);
    db.iterate = (query, ...bindings) => {
      note(query, bindings);
      return iterate(query, ...bindings);
    };

    expect(resealIndexTracker(db, 1, TREE, long("new"))).toBe(true);

    expect(largest).toBeGreaterThan(2_500);
    expect(largest).toBeLessThanOrEqual(1024 * 1024);
    expect(dirty(db, 1)).toEqual(long("new"));
    const plan = db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${pageQuery}`, 1, "", 1);
    expect(plan.map(({ detail }) => detail).join()).toContain("path>?");
  });

  it("rolls reseal back when an entry iterator throws or yields malformed data", () => {
    const db = setup();
    addRepository(db, 1, "/repo");
    expect(resealIndexTracker(db, 1, TREE, [{ path: "kept", flags: INDEX_DIRTY }])).toBe(true);
    function* broken(): Generator<{ path: string; flags: number }> {
      yield { path: "replacement", flags: WORKTREE_DIRTY };
      throw new Error("stop");
    }

    expect(() => resealIndexTracker(db, 1, OTHER_TREE, broken())).toThrow("stop");
    expect(readIndexTrackerState(db, 1)).toEqual({ available: true, baselineTreeOid: TREE });
    expect(dirty(db, 1)).toEqual([{ path: "kept", flags: INDEX_DIRTY }]);
    expect(() => resealIndexTracker(db, 1, TREE, [{ path: "../bad", flags: 3 }])).toThrowError(
      /invalid path/,
    );
    expect(dirty(db, 1)).toEqual([{ path: "kept", flags: INDEX_DIRTY }]);
  });

  it("leaves missing roots incomplete and fails closed on corrupt checkout roots", () => {
    const db = setup();
    addRepository(db, 1, "/repo");
    expect(resealIndexTracker(db, 1, TREE, [{ path: "kept", flags: INDEX_DIRTY }])).toBe(true);
    db.run("DELETE FROM fs_paths WHERE path = '/repo'");
    expect(resealIndexTracker(db, 1, TREE, [])).toBe(false);
    expect(readIndexTrackerState(db, 1)).toEqual({ available: false });
    expect(dirty(db, 1)).toEqual([{ path: "kept", flags: INDEX_DIRTY }]);
    expect(resealIndexTracker(db, 999, TREE, [])).toBe(false);

    db.run("DROP TRIGGER git_checkouts_identity_immutable");
    db.run("PRAGMA ignore_check_constraints = ON");
    db.run("UPDATE git_checkouts SET root = 'relative' WHERE id = 1");
    db.run("PRAGMA ignore_check_constraints = OFF");
    expect(() => resealIndexTracker(db, 1, TREE, [])).toThrowError(
      expect.objectContaining({ code: "ECORRUPT" }),
    );
    expect(dirty(db, 1)).toEqual([{ path: "kept", flags: INDEX_DIRTY }]);
  });

  it("reads state and dirty pages through plain stored-row projections", () => {
    const db = setup();
    addRepository(db, 1, "/repo");
    expect(
      resealIndexTracker(db, 1, TREE, [
        { path: "a", flags: INDEX_DIRTY },
        { path: "b", flags: WORKTREE_DIRTY },
        { path: "c", flags: INDEX_DIRTY | WORKTREE_DIRTY },
      ]),
    ).toBe(true);
    db.storage.histogram = new Map();

    expect(readIndexTrackerState(db, 1)).toEqual({ available: true, baselineTreeOid: TREE });
    expect(dirty(db, 1)).toHaveLength(3);
    const reads = [...db.storage.histogram.keys()]
      .filter(
        (query) => query.includes("FROM git_index_state") || query.includes("FROM git_index_dirty"),
      )
      .join("\n");
    expect(reads).not.toContain("typeof(");
    expect(reads).not.toContain("CAST(");
    expect(reads).toContain("SELECT baseline_tree_oid, format, complete");
    expect(reads).toContain("SELECT path, flags");
    expect(() => iterateIndexTrackerDirty(db, 1, 1001)).toThrowError(/page size/);
  });

  it("accepts paths beyond the former component and page targets", () => {
    const db = setup();
    addRepository(db, 1, "/repo");
    const formerExact = "é".repeat(1_100);
    const formerExcess = `${formerExact}a`;
    const pageExcess = `large/${"x".repeat(1024 * 1024)}`;

    expect(
      resealIndexTracker(db, 1, TREE, [
        { path: formerExact, flags: INDEX_DIRTY },
        { path: formerExcess, flags: WORKTREE_DIRTY },
        { path: pageExcess, flags: INDEX_DIRTY | WORKTREE_DIRTY },
      ]),
    ).toBe(true);
    expect(readIndexTrackerState(db, 1)).toEqual({ available: true, baselineTreeOid: TREE });
    expect(dirty(db, 1)).toEqual([
      { path: pageExcess, flags: INDEX_DIRTY | WORKTREE_DIRTY },
      { path: formerExact, flags: INDEX_DIRTY },
      { path: formerExcess, flags: WORKTREE_DIRTY },
    ]);
  });

  it("streams and reseals past the former dirty-row and page ceilings", () => {
    const db = setup();
    addRepository(db, 1, "/repo");
    function* entries(count: number): Generator<{ path: string; flags: number }> {
      for (let index = 0; index < count; index++) {
        yield { path: `p/${index.toString().padStart(5, "0")}`, flags: (index % 3) + 1 };
      }
    }
    function inspect(
      source: TestDatabase,
      count: number,
      pageRows?: number,
    ): {
      count: number;
      first: { path: string; flags: number } | undefined;
      middle: { path: string; flags: number } | undefined;
      last: { path: string; flags: number } | undefined;
    } {
      let seen = 0;
      let first: { path: string; flags: number } | undefined;
      let middle: { path: string; flags: number } | undefined;
      let last: { path: string; flags: number } | undefined;
      for (const entry of iterateIndexTrackerDirty(source, 1, pageRows)) {
        if (seen === 0) first = entry;
        if (seen === Math.floor(count / 2)) middle = entry;
        last = entry;
        seen++;
      }
      return { count: seen, first, middle, last };
    }

    expect(resealIndexTracker(db, 1, TREE, entries(32_000))).toBe(true);
    let count = 0;
    for (const _entry of iterateIndexTrackerDirty(db, 1)) count++;
    expect(count).toBe(32_000);

    expect(resealIndexTracker(db, 1, OTHER_TREE, entries(32_001))).toBe(true);
    expect(readIndexTrackerState(db, 1)).toEqual({
      available: true,
      baselineTreeOid: OTHER_TREE,
    });
    expect(db.scalar<number>("SELECT COUNT(*) FROM git_index_dirty WHERE checkout_id = 1")).toBe(
      32_001,
    );
    expect(inspect(db, 32_001)).toEqual({
      count: 32_001,
      first: { path: "p/00000", flags: 1 },
      middle: { path: "p/16000", flags: 2 },
      last: { path: "p/32000", flags: 3 },
    });
    const largeEpoch = db.scalar<number>(
      "SELECT root_epoch FROM git_maintenance_control WHERE repo_id = ?",
      sharedId(1),
    );
    if (largeEpoch === undefined) throw new Error("missing large tracker root epoch");

    const cold = new TestDatabase(db.storage);
    expect(readIndexTrackerState(cold, 1)).toEqual({
      available: true,
      baselineTreeOid: OTHER_TREE,
    });
    expect(inspect(cold, 32_001)).toEqual({
      count: 32_001,
      first: { path: "p/00000", flags: 1 },
      middle: { path: "p/16000", flags: 2 },
      last: { path: "p/32000", flags: 3 },
    });
    expect(
      cold.scalar<number>(
        "SELECT root_epoch FROM git_maintenance_control WHERE repo_id = ?",
        sharedId(1),
      ),
    ).toBe(largeEpoch);

    expect(resealIndexTracker(cold, 1, TREE, entries(513))).toBe(true);
    expect(inspect(cold, 513, 1)).toEqual({
      count: 513,
      first: { path: "p/00000", flags: 1 },
      middle: { path: "p/00256", flags: 2 },
      last: { path: "p/00512", flags: 3 },
    });
    expect(readIndexTrackerState(cold, 1)).toEqual({
      available: true,
      baselineTreeOid: TREE,
    });
    expect(
      cold.scalar<number>(
        "SELECT root_epoch FROM git_maintenance_control WHERE repo_id = ?",
        sharedId(1),
      ),
    ).toBe(largeEpoch + 1);
  });

  it("journals semantic and stat-only index mutations with distinct bits", () => {
    const db = setup();
    addRepository(db, 1, "/repo");
    seal(db, 1);
    db.run(
      `INSERT INTO git_index (checkout_id, path, stage, mode, oid, size, mtime, ino, rev)
       VALUES (1, 'a', 0, 33188, ?, 1, 1, 1, 1)`,
      TREE,
    );
    expect(dirty(db, 1)).toEqual([{ path: "a", flags: 3 }]);

    seal(db, 1);
    db.run("UPDATE git_index SET mtime = 2 WHERE checkout_id = 1 AND path = 'a' AND stage = 0");
    expect(dirty(db, 1)).toEqual([{ path: "a", flags: WORKTREE_DIRTY }]);

    seal(db, 1);
    db.run("UPDATE git_index SET path = 'b' WHERE checkout_id = 1 AND path = 'a' AND stage = 0");
    expect(dirty(db, 1)).toEqual([
      { path: "a", flags: 3 },
      { path: "b", flags: 3 },
    ]);
    seal(db, 1);
    db.run("DELETE FROM git_index WHERE checkout_id = 1 AND path = 'b'");
    expect(dirty(db, 1)).toEqual([{ path: "b", flags: 3 }]);
  });

  it("invalidates instead of journaling invalid index paths", () => {
    const db = setup();
    addRepository(db, 1, "/repo");
    seal(db, 1);
    db.run("PRAGMA ignore_check_constraints = ON");
    db.run(
      "INSERT INTO git_index (checkout_id, path, stage, mode, oid) VALUES (1, '', 0, 33188, ?)",
      TREE,
    );
    expect(readIndexTrackerState(db, 1)).toEqual({ available: false });
    expect(dirty(db, 1)).toEqual([]);

    seal(db, 1);
    db.run("DELETE FROM git_index WHERE checkout_id = 1 AND path = ''");
    expect(readIndexTrackerState(db, 1)).toEqual({ available: false });

    db.run(
      "INSERT INTO git_index (checkout_id, path, stage, mode, oid) VALUES (1, 'valid', 0, 33188, ?)",
      TREE,
    );
    seal(db, 1);
    db.run("UPDATE git_index SET path = '' WHERE checkout_id = 1 AND path = 'valid'");
    expect(readIndexTrackerState(db, 1)).toEqual({ available: false });
    expect(dirty(db, 1)).toEqual([{ path: "valid", flags: 3 }]);

    db.run("DELETE FROM git_index WHERE checkout_id = 1 AND path = ''");
    seal(db, 1);
    db.run(
      "INSERT INTO git_index (checkout_id, path, stage, mode, oid) VALUES (1, ?, 0, 33188, ?)",
      "a".repeat(2_201),
      TREE,
    );
    expect(readIndexTrackerState(db, 1)).toEqual({ available: true, baselineTreeOid: TREE });
    expect(dirty(db, 1)).toEqual([
      { path: "a".repeat(2_201), flags: INDEX_DIRTY | WORKTREE_DIRTY },
    ]);
    db.run("PRAGMA ignore_check_constraints = OFF");
  });

  it("journals path mutations and keeps non-ASCII owner mapping exact", () => {
    const db = setup();
    addRepository(db, 1, "/répo");
    seal(db, 1);
    addFile(db, "/répo/žluťoučký", 50);
    expect(dirty(db, 1)).toEqual([{ path: "žluťoučký", flags: WORKTREE_DIRTY }]);

    seal(db, 1);
    db.run("UPDATE fs_paths SET path = '/répo/β', parent = '/répo' WHERE inode = 50");
    expect(dirty(db, 1)).toEqual([
      { path: "žluťoučký", flags: WORKTREE_DIRTY },
      { path: "β", flags: WORKTREE_DIRTY },
    ]);
    seal(db, 1);
    db.run("DELETE FROM fs_paths WHERE inode = 50");
    expect(dirty(db, 1)).toEqual([{ path: "β", flags: WORKTREE_DIRTY }]);
  });

  it("journals node and chunk mutations for every hardlink alias", () => {
    const db = setup();
    addRepository(db, 1, "/repo");
    addFile(db, "/repo/a", 50);
    db.run("INSERT INTO fs_paths (path, parent, inode) VALUES ('/repo/b', '/repo', 50)");
    seal(db, 1);

    db.run("UPDATE fs_nodes SET mtime = 2 WHERE inode = 50");
    expect(dirty(db, 1)).toEqual([
      { path: "a", flags: WORKTREE_DIRTY },
      { path: "b", flags: WORKTREE_DIRTY },
    ]);
    seal(db, 1);
    db.run("INSERT INTO fs_chunks (inode, idx, bytes) VALUES (50, 0, x'01')");
    expect(dirty(db, 1)).toEqual([
      { path: "a", flags: WORKTREE_DIRTY },
      { path: "b", flags: WORKTREE_DIRTY },
    ]);
    seal(db, 1);
    db.run("UPDATE fs_chunks SET bytes = x'02' WHERE inode = 50 AND idx = 0");
    expect(dirty(db, 1)).toHaveLength(2);
    seal(db, 1);
    db.run("DELETE FROM fs_chunks WHERE inode = 50 AND idx = 0");
    expect(dirty(db, 1)).toHaveLength(2);
  });

  it("does not write a mark that is already set", () => {
    const db = setup();
    addRepository(db, 1, "/repo");
    addFile(db, "/repo/a", 50);
    db.run("CREATE TABLE mark_writes (flags INTEGER NOT NULL)");
    for (const event of ["INSERT", "UPDATE"]) {
      db.run(`CREATE TRIGGER mark_${event} AFTER ${event} ON git_index_dirty BEGIN
        INSERT INTO mark_writes (flags) VALUES (NEW.flags);
      END`);
    }
    const writes = (): number[] =>
      db.all<{ flags: number }>("SELECT flags FROM mark_writes").map(({ flags }) => flags);
    seal(db, 1);

    db.run("UPDATE fs_nodes SET mtime = 2 WHERE inode = 50");
    db.run("INSERT INTO fs_chunks (inode, idx, bytes) VALUES (50, 0, x'01')");
    db.run("UPDATE fs_chunks SET bytes = x'02' WHERE inode = 50 AND idx = 0");
    expect(writes()).toEqual([WORKTREE_DIRTY]);

    db.run(
      `INSERT INTO git_index (checkout_id, path, stage, mode, oid, size, mtime, ino, rev)
       VALUES (1, 'a', 0, 33188, ?, 1, 1, 1, 1)`,
      TREE,
    );
    db.run("UPDATE git_index SET mtime = 2 WHERE checkout_id = 1 AND path = 'a'");
    db.run("DELETE FROM git_index WHERE checkout_id = 1 AND path = 'a'");
    expect(writes()).toEqual([WORKTREE_DIRTY, INDEX_DIRTY | WORKTREE_DIRTY]);
    expect(dirty(db, 1)).toEqual([{ path: "a", flags: INDEX_DIRTY | WORKTREE_DIRTY }]);
  });

  it("invalidates on root and ignore-file mutations", () => {
    const db = setup();
    addRepository(db, 1, "/repo");
    seal(db, 1);
    db.run("UPDATE fs_nodes SET mtime = 2 WHERE inode = 11");
    expect(readIndexTrackerState(db, 1)).toEqual({ available: false });

    seal(db, 1);
    addFile(db, "/repo/nested/.gitignore", 50);
    expect(readIndexTrackerState(db, 1)).toEqual({ available: false });
    expect(dirty(db, 1)).toEqual([]);

    seal(db, 1);
    db.run("UPDATE fs_nodes SET mtime = 3 WHERE inode = 50");
    expect(readIndexTrackerState(db, 1)).toEqual({ available: false });
    seal(db, 1);
    db.run("INSERT INTO fs_chunks (inode, idx, bytes) VALUES (50, 0, x'01')");
    expect(readIndexTrackerState(db, 1)).toEqual({ available: false });
  });

  it("assigns filesystem mutations to the nearest nested repository", () => {
    const db = setup();
    addRepository(db, 1, "/outer");
    addRepository(db, 2, "/outer/inner", 20);
    seal(db, 1);
    seal(db, 2);
    addFile(db, "/outer/inner/file", 50);

    expect(dirty(db, 1)).toEqual([]);
    expect(dirty(db, 2)).toEqual([{ path: "file", flags: WORKTREE_DIRTY }]);
  });

  it("handles repository insert, delete, and root changes conservatively", () => {
    const db = setup();
    addRepository(db, 1, "/outer");
    seal(db, 1);
    addRepository(db, 2, "/outer/inner", 20);
    expect(readIndexTrackerState(db, 1)).toEqual({ available: false });
    expect(readIndexTrackerState(db, 2)).toEqual({ available: false });

    seal(db, 1);
    seal(db, 2);
    db.run("DELETE FROM git_repositories WHERE id = ?", sharedId(2));
    expect(readIndexTrackerState(db, 1)).toEqual({ available: false });
    expect(db.scalar<number>("SELECT COUNT(*) FROM git_index_state WHERE checkout_id = 2")).toBe(0);

    addRepository(db, 3, "/other", 30);
    seal(db, 1);
    seal(db, 3);
    expect(() => db.run("UPDATE git_checkouts SET root = '/outer/moved' WHERE id = 3")).toThrow(
      /immutable/,
    );
    expect(readIndexTrackerState(db, 1)).toEqual({ available: true, baselineTreeOid: TREE });
    expect(readIndexTrackerState(db, 3)).toEqual({ available: true, baselineTreeOid: TREE });
  });

  it("does not accumulate journal rows during clone-like writes while incomplete", () => {
    const db = setup();
    addRepository(db, 1, "/repo");
    for (let index = 0; index < 50; index++) {
      const path = `/repo/file-${index}`;
      addFile(db, path, 100 + index);
      db.run("INSERT INTO fs_chunks (inode, idx, bytes) VALUES (?, 0, x'01')", 100 + index);
      db.run(
        `INSERT INTO git_index (checkout_id, path, stage, mode, oid)
         VALUES (1, ?, 0, 33188, ?)`,
        `file-${index}`,
        TREE,
      );
    }
    expect(readIndexTrackerState(db, 1)).toEqual({ available: false });
    expect(dirty(db, 1)).toEqual([]);
    const mutationTriggers = db.all<{ sql: string }>(
      `SELECT sql FROM sqlite_master
        WHERE type = 'trigger'
          AND (name LIKE 'index_tracker_index_%'
            OR name LIKE 'index_tracker_paths_%'
            OR name LIKE 'index_tracker_nodes_%'
            OR name LIKE 'index_tracker_chunks_%')`,
    );
    expect(mutationTriggers).toHaveLength(13);
    for (const trigger of mutationTriggers) {
      expect(trigger.sql).toContain(
        "WHEN EXISTS (SELECT 1 FROM git_index_state WHERE complete = 1)",
      );
    }
  });

  it("advances only sealed baselines, retains dirty rows, and joins an outer rollback", () => {
    const db = setup();
    addRepository(db, 1, "/repo");
    expect(resealIndexTracker(db, 1, TREE, [{ path: "kept", flags: INDEX_DIRTY }])).toBe(true);

    expect(advanceIndexTrackerBaseline(db, 1, OTHER_TREE)).toBe(true);
    expect(readIndexTrackerState(db, 1)).toEqual({
      available: true,
      baselineTreeOid: OTHER_TREE,
    });
    expect(dirty(db, 1)).toEqual([{ path: "kept", flags: INDEX_DIRTY }]);

    expect(() =>
      db.transactionSync(() => {
        expect(advanceIndexTrackerBaseline(db, 1, TREE)).toBe(true);
        throw new Error("rollback");
      }),
    ).toThrow("rollback");
    expect(readIndexTrackerState(db, 1)).toEqual({
      available: true,
      baselineTreeOid: OTHER_TREE,
    });

    invalidateIndexTracker(db, 1);
    expect(advanceIndexTrackerBaseline(db, 1, TREE)).toBe(false);
    expect(dirty(db, 1)).toEqual([{ path: "kept", flags: INDEX_DIRTY }]);
  });
});
