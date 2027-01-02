import { describe, expect, it, vi } from "vitest";
import { blob, type SqlDatabase } from "../packages/do/src/db/db.js";
import { Workspace } from "../packages/do/src/runtime/workspace.js";
import { createGit } from "../packages/git/src/client.js";
import { concat, utf8 } from "../packages/git/src/common/bytes.js";
import {
  hashObject,
  MODE_FILE,
  type ObjectType,
  serializeCommit,
  serializeTree,
} from "../packages/git/src/common/objects.js";
import { SqliteGitDatabase } from "../packages/git/src/store/index.js";
import { advanceMaintenanceMark } from "../packages/git/src/store/maintenance/reachability.js";
import {
  advanceMaintenanceSweep,
  GC_GRACE_MS,
  type MaintenanceSweepProgress,
} from "../packages/git/src/store/maintenance/sweep.js";
import { encodeDeltaHeader } from "../packages/git/src/store/pack/delta.js";
import { PackWriter } from "../packages/git/src/store/pack/writer.js";
import { TestDatabase } from "./helpers/db.js";
import { packOf } from "./helpers/fetch-pack.js";
import { slices } from "./helpers/git.js";
import { promiseMaintenance } from "./helpers/promise-maintenance.js";
import { SqliteTestStorage } from "./helpers/storage.js";

const PERSON = {
  name: "Sweep Fixture",
  email: "sweep@example.com",
  timestamp: 1_700_000_000,
  timezoneOffset: 0,
};

type SweepPhase = "loose" | "packs";

interface MarkInput {
  oid: string;
}

function open(db: SqlDatabase = new TestDatabase()) {
  const database = new SqliteGitDatabase(db, { objectCacheBytes: 8 * 1024 * 1024 });
  const checkout = database.createRepository("/repo", "ref: refs/heads/main");
  const store = database.openCheckout(checkout);
  return { database, checkout, store };
}

function seedRun(
  db: SqlDatabase,
  repoId: number,
  phase: SweepPhase,
  marks: readonly MarkInput[] = [],
): void {
  db.run(
    `INSERT INTO git_maintenance_control (repo_id, root_epoch, next_run_id)
     VALUES (?, 0, 2) ON CONFLICT(repo_id) DO UPDATE SET next_run_id = 2`,
    repoId,
  );
  db.run(
    `INSERT INTO git_maintenance_runs
       (repo_id, run_id, observed_root_epoch, phase, started_ms, root_source,
        reachable_objects, queued_objects)
     SELECT repo_id, 1, root_epoch, ?, ?, 'done', ?, 0
       FROM git_maintenance_control WHERE repo_id = ?`,
    phase,
    GC_GRACE_MS,
    marks.length,
    repoId,
  );
  for (const mark of marks) {
    db.run(
      `INSERT INTO git_maintenance_objects
         (repo_id, run_id, oid, source_mask, expanded, shallow_boundary, edge_cursor)
       VALUES (?, 1, ?, 1, 1, 0, 0)`,
      repoId,
      mark.oid,
    );
  }
}

function candidateAge(db: SqlDatabase, table: string, repoId: number, key: string | number) {
  const column = typeof key === "string" ? "oid" : "pack_id";
  return db.scalar<number>(
    `SELECT unreachable_since_ms FROM ${table} WHERE repo_id = ? AND ${column} = ?`,
    repoId,
    key,
  );
}

function seedBlobId(db: SqlDatabase, repoId: number, contentId: Uint8Array, oid: string): void {
  db.run("INSERT OR IGNORE INTO git_blob_id_state (repo_id, generation) VALUES (?, 1)", repoId);
  db.run(
    `INSERT INTO git_blob_ids (repo_id, content_id, oid, generation)
     VALUES (?, ?, ?, 1)`,
    repoId,
    blob(contentId),
    oid,
  );
}

function advance(
  db: TestDatabase,
  shared: ReturnType<typeof open>["store"]["shared"],
  nowMs: number,
  pageRows = 8,
): MaintenanceSweepProgress {
  // A run decides what is old by the time it started; these start with their sweep.
  db.run("UPDATE git_maintenance_runs SET started_ms = ?", nowMs);
  db.storage.resetCounters();
  const result = advanceMaintenanceSweep(shared, { nowMs, pageRows });
  expect(db.storage.statementCount).toBeLessThan(1_000);
  expect(db.storage.rowCount).toBeLessThan(300);
  return result;
}

function advanceToPhase(
  db: TestDatabase,
  shared: ReturnType<typeof open>["store"]["shared"],
  nowMs: number,
  phase: MaintenanceSweepProgress["phase"],
  pageRows = 8,
): MaintenanceSweepProgress {
  for (let call = 0; call < 1_000; call++) {
    const result = advance(db, shared, nowMs, pageRows);
    if (result.phase === phase) return result;
  }
  throw new Error(`maintenance sweep did not reach ${phase}`);
}

function _literalDelta(baseSize: number, target: Uint8Array): Uint8Array {
  const chunks = [encodeDeltaHeader(baseSize, target.length)];
  for (let offset = 0; offset < target.length; offset += 127) {
    const part = target.subarray(offset, offset + 127);
    chunks.push(new Uint8Array([part.length]), part);
  }
  return concat(chunks);
}

function fullPack(objects: readonly { type: ObjectType; data: Uint8Array }[]): Uint8Array {
  const chunks: Uint8Array[] = [];
  const writer = new PackWriter((chunk) => chunks.push(chunk));
  writer.header(objects.length);
  for (const object of objects) writer.object(object.type, object.data);
  writer.finish();
  return concat(chunks);
}

class FailingCounterDatabase implements SqlDatabase {
  failCounterUpdate = false;

  constructor(readonly inner: TestDatabase) {}

  get storage() {
    return this.inner.storage;
  }

  run(query: string, ...bindings: unknown[]): void {
    this.inner.run(query, ...bindings);
  }

  all<Row extends object>(query: string, ...bindings: unknown[]): Row[] {
    return this.inner.all<Row>(query, ...bindings);
  }

  one<Row extends object>(query: string, ...bindings: unknown[]): Row | undefined {
    if (this.failCounterUpdate && query.includes("SET reclaimed_objects")) {
      throw new Error("simulated counter publication crash");
    }
    return this.inner.one<Row>(query, ...bindings);
  }

  scalar<T>(query: string, ...bindings: unknown[]): T | undefined {
    return this.inner.scalar<T>(query, ...bindings);
  }

  iterate(query: string, ...bindings: unknown[]): Iterable<Record<string, unknown>> {
    return this.inner.iterate(query, ...bindings);
  }

  transactionSync<T>(closure: () => T): T {
    return this.inner.transactionSync(closure);
  }
}

class CorruptAvailabilityDatabase implements SqlDatabase {
  corruptAvailability = false;

  constructor(readonly inner: TestDatabase) {}

  get storage() {
    return this.inner.storage;
  }

  run(query: string, ...bindings: unknown[]): void {
    this.inner.run(query, ...bindings);
  }

  all<Row extends object>(query: string, ...bindings: unknown[]): Row[] {
    return this.inner.all<Row>(query, ...bindings);
  }

  one<Row extends object>(query: string, ...bindings: unknown[]): Row | undefined {
    return this.inner.one<Row>(query, ...bindings);
  }

  scalar<T>(query: string, ...bindings: unknown[]): T | undefined {
    return this.inner.scalar<T>(query, ...bindings);
  }

  *iterate(query: string, ...bindings: unknown[]): Iterable<Record<string, unknown>> {
    for (const row of this.inner.iterate(query, ...bindings)) {
      if (this.corruptAvailability && query.includes("loose-storage-availability")) {
        yield { ...row, has_loose: 2 };
      } else {
        yield row;
      }
    }
  }

  transactionSync<T>(closure: () => T): T {
    return this.inner.transactionSync(closure);
  }
}

describe("maintenance sweep", () => {
  it.each(["loose", "packed"])(
    "keeps a fulfilled %s promise across stale marking and cold sweep",
    async (variant) => {
      const fixture = promiseMaintenance();
      await fixture.runtime().git.init({ dir: "/repo" });
      const store = fixture.store();
      const data = utf8.encode("reachable promised leaf\n");
      const oid = hashObject("blob", data);
      store.registerPromisorRemote("origin", "https://example.test/repo.git");
      store.addPromisedBlobs("origin", [oid]);
      const tree = store.write("tree", serializeTree([{ mode: MODE_FILE, name: "file", oid }]));
      const head = store.write(
        "commit",
        serializeCommit({
          tree,
          parent: [],
          author: PERSON,
          committer: PERSON,
          message: "promise\n",
        }),
      );
      store.setRef("refs/heads/main", head);
      const deadData = utf8.encode("genuinely unreachable\n");
      const dead = hashObject("blob", deadData);
      store.addPromisedBlobs("origin", [dead]);
      await fixture.until("loose");
      expect(fixture.marked(oid)).toBe(0);
      if (variant === "loose") {
        store.write("blob", data);
        store.write("blob", deadData);
      } else {
        await store.packs.ingest(slices(fullPack([{ type: "blob", data }]), 17));
        await store.packs.ingest(slices(fullPack([{ type: "blob", data: deadData }]), 17));
      }
      expect(store.promisedBlobCount()).toBe(0);
      expect(await fixture.call()).toMatchObject({ phase: "roots", restarted: true });
      await fixture.until("finish");
      expect(fixture.marked(oid)).toBe(1);
      const deadPack = fixture.store().packs.lookup(dead)?.packId;
      expect(
        candidateAge(
          fixture.db,
          variant === "loose" ? "git_loose_gc_candidates" : "git_pack_gc_candidates",
          store.repoId,
          deadPack ?? dead,
        ),
      ).toBe(fixture.clock.value);
      fixture.clock.value += GC_GRACE_MS + 1;
      await fixture.until("finish");
      expect(fixture.store().read(dead)).toBeNull();
      await fixture.expectReadable(head, oid, data);
    },
  );

  it.each(["object", "stream", "batch", "packed object", "packed batch"] as const)(
    "keeps an old unreachable object written again until something names it: %s",
    async (variant) => {
      const db = new TestDatabase();
      const { checkout, store } = open(db);
      const data = utf8.encode("written, forgotten, written again\n");
      const oid = hashObject("blob", data);
      const packed = variant.startsWith("packed");
      if (packed) await store.packs.ingest(slices(fullPack([{ type: "blob", data }]), 17));
      else store.write("blob", data);
      const other = store.write("blob", utf8.encode("forgotten for good\n"));
      const nowMs = GC_GRACE_MS + 10;
      db.run(
        `INSERT INTO git_loose_gc_candidates (repo_id, oid, unreachable_since_ms)
         SELECT repo_id, oid, 1 FROM git_objects`,
      );
      db.run(
        `INSERT INTO git_pack_gc_candidates (repo_id, pack_id, unreachable_since_ms)
         SELECT repo_id, pack_id, 1 FROM git_pack_meta`,
      );

      if (variant.endsWith("object")) store.write("blob", data);
      else if (variant === "stream") store.writeStream("blob", data.length, () => [data]);
      else store.writeObjects((batch) => batch.write("blob", data));
      seedRun(db, checkout.repoId, "loose");
      advanceToPhase(db, store.shared, nowMs, "finish");

      expect(store.read(oid)?.data).toEqual(data);
      expect(store.read(other)).toBeNull();
      const table = packed ? "git_pack_gc_candidates" : "git_loose_gc_candidates";
      expect(db.scalar(`SELECT unreachable_since_ms FROM ${table}`)).toBe(nowMs);
    },
  );

  it("converges loose candidates behind an OID cursor, preserves first age, and resumes cold", () => {
    const db = new TestDatabase();
    const { checkout, store } = open(db);
    const retained = store.write("blob", utf8.encode("retained\n"));
    const aged = store.write("blob", utf8.encode("aged unreachable\n"));
    const fresh = store.write("blob", utf8.encode("fresh unreachable\n"));
    seedRun(db, checkout.repoId, "loose", [{ oid: retained }]);
    db.run(
      `INSERT INTO git_loose_gc_candidates (repo_id, oid, unreachable_since_ms)
       VALUES (?, ?, 3), (?, ?, 7)`,
      checkout.repoId,
      retained,
      checkout.repoId,
      aged,
    );

    expect(advance(db, store.shared, 100, 1)).toMatchObject({
      phase: "loose",
      status: "progress",
    });
    // The aged candidate is inside its grace, so only these two need an action.
    const firstOid = retained < fresh ? retained : fresh;
    expect(
      db.scalar<string>(
        "SELECT cursor_text FROM git_maintenance_runs WHERE repo_id = ?",
        checkout.repoId,
      ),
    ).toBe(firstOid);
    const reopened = new SqliteGitDatabase(db, { objectCacheBytes: 8 * 1024 * 1024 });
    const cold = reopened.openCheckout(checkout.id);
    advanceToPhase(db, cold.shared, 100, "packs", 1);

    expect(candidateAge(db, "git_loose_gc_candidates", checkout.repoId, retained)).toBeUndefined();
    expect(candidateAge(db, "git_loose_gc_candidates", checkout.repoId, aged)).toBe(7);
    expect(candidateAge(db, "git_loose_gc_candidates", checkout.repoId, fresh)).toBe(100);
    expect(
      db.one<{ cursor_checkout_id: null; cursor_text: null; cursor_ordinal: null }>(
        `SELECT cursor_checkout_id, cursor_text, cursor_ordinal
           FROM git_maintenance_runs WHERE repo_id = ?`,
        checkout.repoId,
      ),
    ).toEqual({ cursor_checkout_id: null, cursor_text: null, cursor_ordinal: null });
  });

  it("returns root-changed without changing candidates or downstream state", () => {
    const db = new TestDatabase();
    const { checkout, store } = open(db);
    const oid = store.write("blob", utf8.encode("root drift\n"));
    seedRun(db, checkout.repoId, "loose");
    db.run(
      "INSERT INTO git_loose_gc_candidates (repo_id, oid, unreachable_since_ms) VALUES (?, ?, 4)",
      checkout.repoId,
      oid,
    );
    db.run("UPDATE git_maintenance_control SET root_epoch = 1 WHERE repo_id = ?", checkout.repoId);

    expect(advance(db, store.shared, 100)).toMatchObject({
      phase: "loose",
      status: "root-changed",
    });
    expect(candidateAge(db, "git_loose_gc_candidates", checkout.repoId, oid)).toBe(4);
    expect(
      db.one<{ phase: string; reclaimed_objects: number }>(
        "SELECT phase, reclaimed_objects FROM git_maintenance_runs WHERE repo_id = ?",
        checkout.repoId,
      ),
    ).toEqual({ phase: "loose", reclaimed_objects: 0 });
  });

  it("deletes loose storage at the exact boundary and clears derived rows and warmed caches", () => {
    const beforeDb = new TestDatabase();
    const before = open(beforeDb);
    const beforeData = utf8.encode("not eligible yet\n");
    const beforeOid = before.store.write("blob", beforeData);
    seedRun(beforeDb, before.checkout.repoId, "loose");
    beforeDb.run(
      `INSERT INTO git_loose_gc_candidates (repo_id, oid, unreachable_since_ms)
       VALUES (?, ?, 100)`,
      before.checkout.repoId,
      beforeOid,
    );
    expect(advance(beforeDb, before.store.shared, 100 + GC_GRACE_MS - 1)).toMatchObject({
      phase: "packs",
      status: "phase-complete",
      nextEligibleMs: 100 + GC_GRACE_MS,
    });
    expect(before.store.read(beforeOid)?.data).toEqual(beforeData);

    const db = new TestDatabase();
    const { checkout, store } = open(db);
    const blobData = utf8.encode("doomed blob\n");
    const blobOid = store.write("blob", blobData);
    const treeData = serializeTree([{ mode: MODE_FILE, name: "file", oid: blobOid }]);
    const treeOid = store.write("tree", treeData);
    const commitData = serializeCommit({
      tree: treeOid,
      parent: [],
      author: PERSON,
      committer: PERSON,
      message: "doomed commit\n",
    });
    const commitOid = store.write("commit", commitData);
    const survivorData = utf8.encode("retained loose object\n");
    const survivorOid = store.write("blob", survivorData);
    seedRun(db, checkout.repoId, "loose", [{ oid: survivorOid }]);
    for (const oid of [blobOid, treeOid, commitOid]) {
      db.run(
        `INSERT INTO git_loose_gc_candidates (repo_id, oid, unreachable_since_ms)
         VALUES (?, ?, 100)`,
        checkout.repoId,
        oid,
      );
    }
    seedBlobId(db, checkout.repoId, new Uint8Array([1, 2, 3]), blobOid);
    const doomedStoredBytes = db.scalar<number>(
      `SELECT sum(length(data)) FROM git_object_chunks
        WHERE repo_id = ? AND oid IN (?, ?, ?)`,
      checkout.repoId,
      blobOid,
      treeOid,
      commitOid,
    );
    expect(store.read(blobOid)?.data).toEqual(blobData);
    expect(store.read(treeOid)?.data).toEqual(treeData);
    expect(store.cachedCommit(commitOid)?.commit.message).toBe("doomed commit\n");

    advanceToPhase(db, store.shared, 100 + GC_GRACE_MS, "packs");

    expect(store.read(blobOid)).toBeNull();
    expect(store.read(treeOid)).toBeNull();
    expect(store.read(commitOid)).toBeNull();
    expect(store.read(survivorOid)?.data).toEqual(survivorData);
    expect(store.shared.hasLoose).toBe(true);
    expect(store.cachedCommit(commitOid)).toBeNull();
    expect(
      db.scalar<number>("SELECT count(*) FROM git_blob_ids WHERE repo_id = ?", checkout.repoId),
    ).toBe(0);
    expect(
      db.scalar<number>("SELECT count(*) FROM git_commits WHERE repo_id = ?", checkout.repoId),
    ).toBe(0);
    expect(
      db.scalar<number>("SELECT count(*) FROM git_tree_sources WHERE repo_id = ?", checkout.repoId),
    ).toBe(0);
    expect(
      db.one<{ reclaimed_objects: number; reclaimed_bytes: number }>(
        "SELECT reclaimed_objects, reclaimed_bytes FROM git_maintenance_runs WHERE repo_id = ?",
        checkout.repoId,
      ),
    ).toEqual({
      reclaimed_objects: 3,
      reclaimed_bytes: doomedStoredBytes,
    });
  });

  it("retains mixed packs and sweeps a wholly unreachable pack at the exact boundary", async () => {
    const db = new TestDatabase();
    const { checkout, store } = open(db);
    const liveData = utf8.encode("packed live\n");
    const incidentalData = utf8.encode("packed incidental\n");
    const deadData = utf8.encode("packed dead\n");
    const liveOid = store.write("blob", liveData);
    const incidentalOid = store.write("blob", incidentalData);
    const deadOid = store.write("blob", deadData);
    const mixed = await store.packs.ingest(
      slices(
        fullPack([
          { type: "blob", data: liveData },
          { type: "blob", data: incidentalData },
        ]),
        17,
      ),
    );
    const dead = await store.packs.ingest(slices(fullPack([{ type: "blob", data: deadData }]), 13));
    for (const oid of [liveOid, incidentalOid, deadOid]) {
      db.run("DELETE FROM git_objects WHERE repo_id = ? AND oid = ?", checkout.repoId, oid);
    }
    seedBlobId(db, checkout.repoId, new Uint8Array([9, 9, 9]), deadOid);
    seedRun(db, checkout.repoId, "packs", [{ oid: liveOid }]);
    db.run(
      `INSERT INTO git_pack_gc_candidates (repo_id, pack_id, unreachable_since_ms)
       VALUES (?, ?, 3)`,
      checkout.repoId,
      mixed.packId,
    );

    expect(advance(db, store.shared, 100)).toMatchObject({
      phase: "finish",
      reclaimedPacks: 0,
      nextEligibleMs: 100 + GC_GRACE_MS,
    });
    expect(
      candidateAge(db, "git_pack_gc_candidates", checkout.repoId, mixed.packId),
    ).toBeUndefined();
    expect(candidateAge(db, "git_pack_gc_candidates", checkout.repoId, dead.packId)).toBe(100);
    // The next run's pack phase, over the same marks, reaches the grace boundary.
    db.run(
      "UPDATE git_maintenance_runs SET phase = 'packs' WHERE repo_id = ? AND run_id = 1",
      checkout.repoId,
    );
    expect(advance(db, store.shared, 100 + GC_GRACE_MS)).toMatchObject({
      reclaimedObjects: 1,
      reclaimedPacks: 1,
      reclaimedBytes: dead.bytes,
    });
    expect(store.read(liveOid)?.data).toEqual(liveData);
    expect(store.read(incidentalOid)?.data).toEqual(incidentalData);
    expect(store.read(deadOid)).toBeNull();
    expect(
      db.scalar<number>("SELECT count(*) FROM git_blob_ids WHERE repo_id = ?", checkout.repoId),
    ).toBe(0);
    expect(
      db.scalar<number>("SELECT count(*) FROM git_pack_meta WHERE repo_id = ?", checkout.repoId),
    ).toBe(1);
    expect(
      db.scalar<number>(
        "SELECT count(*) FROM git_pack_data WHERE repo_id = ? AND pack_id = ?",
        checkout.repoId,
        dead.packId,
      ),
    ).toBe(0);
    expect(advance(db, store.shared, 100 + GC_GRACE_MS)).toMatchObject({
      phase: "finish",
      status: "complete",
    });
  });

  it("sweeps a redundant marked copy and keeps its canonical holder and blob mapping", async () => {
    const db = new TestDatabase();
    const { checkout, store } = open(db);
    const data = utf8.encode("reachable duplicate\n");
    const oid = hashObject("blob", data);
    const bytes = fullPack([{ type: "blob", data }]);
    const first = await store.packs.ingest(slices(bytes, 17));
    const later = await store.packs.ingest(slices(bytes, 17));
    seedRun(db, checkout.repoId, "packs", [{ oid }]);
    seedBlobId(db, checkout.repoId, new Uint8Array([7]), oid);
    expect(advance(db, store.shared, 100)).toMatchObject({ phase: "finish", reclaimedPacks: 0 });
    expect(
      candidateAge(db, "git_pack_gc_candidates", checkout.repoId, first.packId),
    ).toBeUndefined();
    expect(candidateAge(db, "git_pack_gc_candidates", checkout.repoId, later.packId)).toBe(100);
    db.run("UPDATE git_maintenance_runs SET phase = 'packs' WHERE repo_id = ?", checkout.repoId);
    // Written again, the object protects its canonical holder only.
    store.write("blob", data);
    expect(advance(db, store.shared, 100 + GC_GRACE_MS)).toMatchObject({ reclaimedPacks: 1 });
    expect(store.packs.lookup(oid)?.packId).toBe(first.packId);
    expect(store.read(oid)?.data).toEqual(data);
    expect(
      db.scalar<number>("SELECT count(*) FROM git_pack_meta WHERE pack_id = ?", later.packId),
    ).toBe(0);
    expect(db.scalar<number>("SELECT count(*) FROM git_blob_ids WHERE oid = ?", oid)).toBe(1);
    expect(advance(db, store.shared, 100 + GC_GRACE_MS)).toMatchObject({ phase: "finish" });
  });

  it("marks the surviving holder after the earlier pack is deleted", async () => {
    const db = new TestDatabase();
    const { checkout, store } = open(db);
    const data = utf8.encode("promoted reachable duplicate\n");
    const oid = hashObject("blob", data);
    const bytes = fullPack([{ type: "blob", data }]);
    const first = await store.packs.ingest(slices(bytes, 17));
    const later = await store.packs.ingest(slices(bytes, 17));
    seedRun(db, checkout.repoId, "packs", [{ oid }]);
    advance(db, store.shared, 100);
    expect(candidateAge(db, "git_pack_gc_candidates", checkout.repoId, later.packId)).toBe(100);
    store.packs.deleteCompletePacks([first.packId]);
    db.run("DELETE FROM git_maintenance_runs WHERE repo_id = ?", checkout.repoId);
    seedRun(db, checkout.repoId, "packs", [{ oid }]);
    expect(advance(db, store.shared, 100 + GC_GRACE_MS)).toMatchObject({
      phase: "finish",
      reclaimedPacks: 0,
    });
    expect(
      candidateAge(db, "git_pack_gc_candidates", checkout.repoId, later.packId),
    ).toBeUndefined();
    expect(store.packs.lookup(oid)?.packId).toBe(later.packId);
    expect(store.read(oid)?.data).toEqual(data);
  });

  it.each([false, true])(
    "sweeps a canonical holder with a fallback (loose shadow: %s)",
    async (loose) => {
      const db = new TestDatabase();
      const { checkout, store } = open(db);
      const data = utf8.encode("unreachable duplicate\n");
      const oid = hashObject("blob", data);
      if (loose) store.write("blob", data);
      const bytes = fullPack([{ type: "blob", data }]);
      const first = await store.packs.ingest(slices(bytes, 17));
      const later = await store.packs.ingest(slices(bytes, 17));
      seedRun(db, checkout.repoId, "packs");
      seedBlobId(db, checkout.repoId, new Uint8Array([8]), oid);
      db.run(
        "INSERT INTO git_pack_gc_candidates (repo_id, pack_id, unreachable_since_ms) VALUES (?, ?, 100)",
        checkout.repoId,
        first.packId,
      );
      expect(advance(db, store.shared, 100 + GC_GRACE_MS)).toMatchObject({ reclaimedPacks: 1 });
      expect(store.packs.lookup(oid)?.packId).toBe(later.packId);
      expect(store.read(oid)?.data).toEqual(data);
      expect(db.scalar<number>("SELECT count(*) FROM git_blob_ids WHERE oid = ?", oid)).toBe(
        loose ? 1 : 0,
      );
    },
  );

  it("pins every rewritten maintenance query to OID or physical-entry seeks", async () => {
    const db = new TestDatabase();
    const { database, checkout, store } = open(db);
    const data = utf8.encode("rooted leaf\n");
    const oid = hashObject("blob", data);
    const treeData = serializeTree([{ mode: MODE_FILE, name: "leaf", oid }]);
    const tree = hashObject("tree", treeData);
    const commitData = serializeCommit({
      tree,
      parent: [],
      author: PERSON,
      committer: PERSON,
      message: "root\n",
    });
    const head = hashObject("commit", commitData);
    const bytes = fullPack([
      { type: "blob", data },
      { type: "tree", data: treeData },
      { type: "commit", data: commitData },
    ]);
    await store.packs.ingest(slices(bytes, 17));
    await store.packs.ingest(slices(bytes, 17));
    store.setRef("refs/heads/main", head);
    const loose = store.write("blob", utf8.encode("unreachable loose\n"));
    // Something to delete, so that the run also looks for recent objects.
    db.run(
      `INSERT INTO git_loose_gc_candidates (repo_id, oid, unreachable_since_ms)
       VALUES (?, ?, 1)`,
      checkout.repoId,
      loose,
    );
    const nowMs = 100 + GC_GRACE_MS;
    const all = vi.spyOn(db, "all");
    const iterate = vi.spyOn(db, "iterate");
    const run = vi.spyOn(db, "run");
    try {
      for (let step = 0; ; step++) {
        if (step > 100) throw new Error("root snapshot did not finish");
        if (database.advanceMaintenanceRootSnapshot(checkout.repoId, { nowMs }).complete) break;
      }
      for (let step = 0; ; step++) {
        if (step > 100) throw new Error("marking did not finish");
        if (advanceMaintenanceMark(store.shared).status === "complete") break;
      }
      advanceToPhase(db, store.shared, nowMs, "finish");
      db.run(
        "UPDATE git_maintenance_runs SET phase = 'loose', next_eligible_ms = NULL WHERE repo_id = ?",
        checkout.repoId,
      );
      advanceToPhase(db, store.shared, nowMs + GC_GRACE_MS, "finish");
      const queries = new Map(
        [...all.mock.calls, ...iterate.mock.calls, ...run.mock.calls]
          .filter(
            ([sql]) =>
              sql.includes("git_pack_entries candidate") &&
              (sql.includes("maintenance-edge-targets") ||
                sql.includes("maintenance-object-info") ||
                sql.includes("loose_type") ||
                sql.includes("pack-sweep-page") ||
                sql.includes("maintenance-sweep-victim") ||
                sql.includes("maintenance-recent-pack */") ||
                sql.includes("AS actionable") ||
                sql.startsWith("DELETE FROM git_blob_ids") ||
                (sql.startsWith("DELETE FROM git_commits") &&
                  sql.includes("git_commits.object_size"))),
          )
          .map(([sql, ...bindings]) => [sql, bindings]),
      );
      expect(queries.size).toBe(11);
      for (const [sql, bindings] of queries) {
        const plan = db
          .all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...bindings)
          .map((row) => row.detail);
        expect(
          plan.some((row) =>
            /SEARCH candidate USING COVERING INDEX git_pack_entries_by_oid \(repo_id=\? AND oid=\?\)/.test(
              row,
            ),
          ),
          sql,
        ).toBe(true);
        for (const row of plan) {
          expect(row, sql).not.toMatch(/^SCAN (candidate|packed|object)\b/);
          expect(row, sql).not.toMatch(
            /SEARCH (candidate|packed|object) USING PRIMARY KEY \(repo_id=\?\)(?: |$)/,
          );
        }
      }
      expect(store.read(oid)?.data).toEqual(data);
    } finally {
      vi.restoreAllMocks();
      db.storage.db.close();
    }
  });

  it("preserves an existing pack age and retains it one millisecond before eligibility", async () => {
    const db = new TestDatabase();
    const { checkout, store } = open(db);
    const result = await store.packs.ingest(
      slices(fullPack([{ type: "blob", data: utf8.encode("aged pack\n") }]), 11),
    );
    seedRun(db, checkout.repoId, "packs");
    db.run(
      `INSERT INTO git_pack_gc_candidates (repo_id, pack_id, unreachable_since_ms)
       VALUES (?, ?, 7)`,
      checkout.repoId,
      result.packId,
    );

    expect(advance(db, store.shared, 7 + GC_GRACE_MS - 1)).toMatchObject({
      phase: "finish",
      status: "complete",
      nextEligibleMs: 7 + GC_GRACE_MS,
      reclaimedPacks: 0,
    });
    expect(candidateAge(db, "git_pack_gc_candidates", checkout.repoId, result.packId)).toBe(7);
    expect(
      db.scalar<number>(
        "SELECT count(*) FROM git_pack_meta WHERE repo_id = ? AND pack_id = ?",
        checkout.repoId,
        result.packId,
      ),
    ).toBe(1);
  });

  it("removes a candidate that becomes marked during pack sweep", async () => {
    const db = new TestDatabase();
    const { checkout, store } = open(db);
    const data = utf8.encode("marked during sweep\n");
    const result = await store.packs.ingest(slices(fullPack([{ type: "blob", data }]), 11));
    const oid = db.scalar<string>(
      "SELECT oid FROM git_pack_entries WHERE repo_id = ? AND pack_id = ?",
      checkout.repoId,
      result.packId,
    );
    if (oid === undefined) throw new Error("pack fixture did not publish its object");
    seedRun(db, checkout.repoId, "packs", [{ oid }]);
    db.run(
      `INSERT INTO git_pack_gc_candidates (repo_id, pack_id, unreachable_since_ms)
       VALUES (?, ?, 0)`,
      checkout.repoId,
      result.packId,
    );

    expect(advance(db, store.shared, GC_GRACE_MS)).toMatchObject({
      phase: "finish",
      reclaimedObjects: 0,
      reclaimedPacks: 0,
      reclaimedBytes: 0,
    });
    expect(
      candidateAge(db, "git_pack_gc_candidates", checkout.repoId, result.packId),
    ).toBeUndefined();
    expect(store.read(oid)?.data).toEqual(data);
  });

  it("publishes the minimum next eligibility across loose and packed candidates", async () => {
    const db = new TestDatabase();
    const { checkout, store } = open(db);
    const looseOid = store.write("blob", utf8.encode("future loose\n"));
    const packed = await store.packs.ingest(
      slices(fullPack([{ type: "blob", data: utf8.encode("future packed\n") }]), 13),
    );
    seedRun(db, checkout.repoId, "loose");
    db.run(
      `INSERT INTO git_loose_gc_candidates (repo_id, oid, unreachable_since_ms)
       VALUES (?, ?, 200)`,
      checkout.repoId,
      looseOid,
    );
    db.run(
      `INSERT INTO git_pack_gc_candidates (repo_id, pack_id, unreachable_since_ms)
       VALUES (?, ?, 100)`,
      checkout.repoId,
      packed.packId,
    );

    expect(advance(db, store.shared, 1)).toMatchObject({
      phase: "packs",
      nextEligibleMs: 200 + GC_GRACE_MS,
    });
    expect(advance(db, store.shared, 1)).toMatchObject({
      phase: "finish",
      status: "complete",
      nextEligibleMs: 100 + GC_GRACE_MS,
    });
  });

  it("removes a stale pending candidate directly during pack sweep", () => {
    const db = new TestDatabase();
    const { checkout, store } = open(db);
    seedRun(db, checkout.repoId, "packs");
    db.run(
      `INSERT INTO git_pack_meta (repo_id, pack_id, size, count, state, created)
       VALUES (?, 99, 0, 0, 'pending', 1)`,
      checkout.repoId,
    );
    db.run(
      `INSERT INTO git_pack_gc_candidates (repo_id, pack_id, unreachable_since_ms)
       VALUES (?, 99, 1)`,
      checkout.repoId,
    );

    expect(advance(db, store.shared, 100, 1)).toMatchObject({
      phase: "packs",
      reclaimedObjects: 0,
      reclaimedPacks: 0,
    });
    expect(
      db.scalar<number>(
        "SELECT count(*) FROM git_pack_gc_candidates WHERE repo_id = ?",
        checkout.repoId,
      ),
    ).toBe(0);
    expect(
      db.scalar(
        "SELECT cursor_ordinal FROM git_maintenance_runs WHERE repo_id = ?",
        checkout.repoId,
      ),
    ).toBe(99);
    expect(
      db.scalar("SELECT cursor_text FROM git_maintenance_runs WHERE repo_id = ?", checkout.repoId),
    ).toBeNull();
    expect(
      db.scalar<number>("SELECT count(*) FROM git_pack_meta WHERE repo_id = ?", checkout.repoId),
    ).toBe(1);
    expect(advance(db, store.shared, 100)).toMatchObject({ phase: "finish", status: "complete" });
  });

  it("rolls back loose deletion and counters when publication fails", () => {
    const inner = new TestDatabase();
    const db = new FailingCounterDatabase(inner);
    const { checkout, store } = open(db);
    const data = utf8.encode("rollback object\n");
    const oid = store.write("blob", data);
    seedRun(db, checkout.repoId, "loose");
    db.run(
      `INSERT INTO git_loose_gc_candidates (repo_id, oid, unreachable_since_ms)
       VALUES (?, ?, 0)`,
      checkout.repoId,
      oid,
    );
    db.failCounterUpdate = true;

    expect(() => advanceMaintenanceSweep(store.shared, { nowMs: GC_GRACE_MS })).toThrow(
      "simulated counter publication crash",
    );
    expect(store.read(oid)?.data).toEqual(data);
    expect(candidateAge(inner, "git_loose_gc_candidates", checkout.repoId, oid)).toBe(0);
    expect(
      inner.scalar<number>(
        "SELECT reclaimed_objects FROM git_maintenance_runs WHERE repo_id = ?",
        checkout.repoId,
      ),
    ).toBe(0);
  });

  it("rolls back every packed row and projection when counter publication fails", async () => {
    const inner = new TestDatabase();
    const db = new FailingCounterDatabase(inner);
    const { checkout, store } = open(db);
    const blobData = utf8.encode("packed rollback blob\n");
    const blobOid = hashObject("blob", blobData);
    const treeData = serializeTree([{ mode: MODE_FILE, name: "file", oid: blobOid }]);
    const treeOid = hashObject("tree", treeData);
    const commitData = serializeCommit({
      tree: treeOid,
      parent: [],
      author: PERSON,
      committer: PERSON,
      message: "packed rollback commit\n",
    });
    const commitOid = hashObject("commit", commitData);
    const packed = await store.packs.ingest(
      slices(
        fullPack([
          { type: "blob", data: blobData },
          { type: "tree", data: treeData },
          { type: "commit", data: commitData },
        ]),
        17,
      ),
    );
    seedRun(db, checkout.repoId, "packs");
    db.run(
      `INSERT INTO git_pack_gc_candidates (repo_id, pack_id, unreachable_since_ms)
       VALUES (?, ?, 0)`,
      checkout.repoId,
      packed.packId,
    );
    seedBlobId(db, checkout.repoId, new Uint8Array([4, 5, 6]), blobOid);
    expect(store.read(blobOid)?.data).toEqual(blobData);
    expect(store.read(treeOid)?.data).toEqual(treeData);
    // Ingest projects no tree (ADR-0030); a first walk creates the projection the rollback keeps.
    expect([...store.walkTree(treeOid)]).toHaveLength(1);
    expect(store.cachedCommit(commitOid)?.commit.message).toBe("packed rollback commit\n");
    const dataRows = inner.scalar<number>(
      "SELECT count(*) FROM git_pack_data WHERE repo_id = ? AND pack_id = ?",
      checkout.repoId,
      packed.packId,
    );
    if (dataRows === undefined || dataRows < 1) throw new Error("pack fixture has no data rows");
    db.failCounterUpdate = true;

    expect(() => advanceMaintenanceSweep(store.shared, { nowMs: GC_GRACE_MS })).toThrow(
      "simulated counter publication crash",
    );
    expect(
      inner.scalar<number>(
        "SELECT count(*) FROM git_pack_meta WHERE repo_id = ? AND pack_id = ?",
        checkout.repoId,
        packed.packId,
      ),
    ).toBe(1);
    expect(
      inner.scalar<number>(
        "SELECT count(*) FROM git_pack_data WHERE repo_id = ? AND pack_id = ?",
        checkout.repoId,
        packed.packId,
      ),
    ).toBe(dataRows);
    expect(
      inner.scalar<number>(
        "SELECT count(*) FROM git_pack_entries WHERE repo_id = ? AND pack_id = ?",
        checkout.repoId,
        packed.packId,
      ),
    ).toBe(3);
    expect(candidateAge(inner, "git_pack_gc_candidates", checkout.repoId, packed.packId)).toBe(0);
    expect(
      inner.scalar<number>("SELECT count(*) FROM git_blob_ids WHERE repo_id = ?", checkout.repoId),
    ).toBe(1);
    expect(
      inner.scalar<number>(
        "SELECT count(*) FROM git_tree_sources WHERE repo_id = ?",
        checkout.repoId,
      ),
    ).toBe(1);
    expect(
      inner.scalar<number>("SELECT count(*) FROM git_commits WHERE repo_id = ?", checkout.repoId),
    ).toBe(1);
    expect(
      inner.one<{ reclaimed_objects: number; reclaimed_packs: number; reclaimed_bytes: number }>(
        `SELECT reclaimed_objects, reclaimed_packs, reclaimed_bytes
           FROM git_maintenance_runs WHERE repo_id = ?`,
        checkout.repoId,
      ),
    ).toEqual({ reclaimed_objects: 0, reclaimed_packs: 0, reclaimed_bytes: 0 });
    expect(store.read(blobOid)?.data).toEqual(blobData);
    expect(store.read(treeOid)?.data).toEqual(treeData);
    expect(store.read(commitOid)?.data).toEqual(commitData);
    expect(store.cachedCommit(commitOid)?.commit.message).toBe("packed rollback commit\n");
  });

  it("recovers exactly after cache revalidation fails following committed pack deletion", async () => {
    const inner = new TestDatabase();
    const db = new CorruptAvailabilityDatabase(inner);
    const { checkout, store } = open(db);
    const survivorData = utf8.encode("authoritative survivor\n");
    const survivorOid = store.write("blob", survivorData);
    const deadData = utf8.encode("deleted despite probe failure\n");
    const deadOid = hashObject("blob", deadData);
    const packed = await store.packs.ingest(
      slices(fullPack([{ type: "blob", data: deadData }]), 13),
    );
    seedRun(db, checkout.repoId, "packs", [{ oid: survivorOid }]);
    db.run(
      `INSERT INTO git_pack_gc_candidates (repo_id, pack_id, unreachable_since_ms)
       VALUES (?, ?, 0)`,
      checkout.repoId,
      packed.packId,
    );
    expect(store.read(deadOid)?.data).toEqual(deadData);
    expect(store.read(survivorOid)?.data).toEqual(survivorData);
    db.corruptAvailability = true;

    expect(() => advanceMaintenanceSweep(store.shared, { nowMs: GC_GRACE_MS })).toThrow(
      /availability probe/,
    );
    expect(
      inner.scalar<number>(
        "SELECT count(*) FROM git_pack_meta WHERE repo_id = ? AND pack_id = ?",
        checkout.repoId,
        packed.packId,
      ),
    ).toBe(0);
    expect(
      candidateAge(inner, "git_pack_gc_candidates", checkout.repoId, packed.packId),
    ).toBeUndefined();
    expect(
      inner.one<{ reclaimed_objects: number; reclaimed_packs: number; reclaimed_bytes: number }>(
        `SELECT reclaimed_objects, reclaimed_packs, reclaimed_bytes
           FROM git_maintenance_runs WHERE repo_id = ?`,
        checkout.repoId,
      ),
    ).toEqual({ reclaimed_objects: 1, reclaimed_packs: 1, reclaimed_bytes: packed.bytes });
    expect(store.read(deadOid)).toBeNull();
    expect(store.read(survivorOid)?.data).toEqual(survivorData);

    db.corruptAvailability = false;
    const coldDatabase = new SqliteGitDatabase(inner, { objectCacheBytes: 8 * 1024 * 1024 });
    const cold = coldDatabase.openCheckout(checkout.id);
    expect(advanceMaintenanceSweep(cold.shared, { nowMs: GC_GRACE_MS })).toMatchObject({
      phase: "finish",
      status: "complete",
      reclaimedObjects: 1,
      reclaimedPacks: 1,
      reclaimedBytes: packed.bytes,
    });
    expect(cold.read(deadOid)).toBeNull();
    expect(cold.read(survivorOid)?.data).toEqual(survivorData);
  });

  it("fails counter exhaustion closed and preserves eligible storage", () => {
    const db = new TestDatabase();
    const { checkout, store } = open(db);
    const data = utf8.encode("counter overflow\n");
    const oid = store.write("blob", data);
    seedRun(db, checkout.repoId, "loose");
    db.run(
      `UPDATE git_maintenance_runs SET reclaimed_objects = ? WHERE repo_id = ?`,
      Number.MAX_SAFE_INTEGER,
      checkout.repoId,
    );
    db.run(
      `INSERT INTO git_loose_gc_candidates (repo_id, oid, unreachable_since_ms)
       VALUES (?, ?, 0)`,
      checkout.repoId,
      oid,
    );

    expect(() => advanceMaintenanceSweep(store.shared, { nowMs: GC_GRACE_MS })).toThrow(
      /counters are exhausted/,
    );
    expect(store.read(oid)?.data).toEqual(data);
    expect(candidateAge(db, "git_loose_gc_candidates", checkout.repoId, oid)).toBe(0);
  });

  it("rejects bounded caller inputs", () => {
    const db = new TestDatabase();
    const { store } = open(db);

    expect(() => advanceMaintenanceSweep(store.shared, { nowMs: -1 })).toThrow(/clock/);
    expect(() => advanceMaintenanceSweep(store.shared, { nowMs: 1, pageRows: 129 })).toThrow(
      /page size/,
    );
  });
  it("keeps every stateless loose page within the statement target and memory envelope", () => {
    const db = new TestDatabase();
    const { checkout, store } = open(db);
    for (let index = 0; index < 257; index++) {
      store.write("blob", utf8.encode(`bounded ${index}\n`));
    }
    seedRun(db, checkout.repoId, "loose");

    for (let call = 0; call < 20; call++) {
      const result = advance(db, store.shared, 10, 32);
      if (result.phase === "packs") break;
    }
    expect(
      db.scalar<number>(
        "SELECT count(*) FROM git_loose_gc_candidates WHERE repo_id = ?",
        checkout.repoId,
      ),
    ).toBe(257);
    expect(
      db.scalar<string>(
        "SELECT phase FROM git_maintenance_runs WHERE repo_id = ?",
        checkout.repoId,
      ),
    ).toBe("packs");
  });

  it("nominates and sweeps in one loose page without sweeping the fresh nomination", () => {
    const db = new TestDatabase();
    const { checkout, store } = open(db);
    const aged = store.write("blob", utf8.encode("aged in the same page\n"));
    const fresh = store.write("blob", utf8.encode("fresh in the same page\n"));
    seedRun(db, checkout.repoId, "loose");
    db.run(
      `INSERT INTO git_loose_gc_candidates (repo_id, oid, unreachable_since_ms)
       VALUES (?, ?, 0)`,
      checkout.repoId,
      aged,
    );

    expect(advance(db, store.shared, GC_GRACE_MS)).toMatchObject({
      phase: "loose",
      status: "progress",
      reclaimedObjects: 1,
    });
    expect(store.read(aged)).toBeNull();
    expect(candidateAge(db, "git_loose_gc_candidates", checkout.repoId, fresh)).toBe(GC_GRACE_MS);
    expect(advance(db, store.shared, GC_GRACE_MS)).toMatchObject({
      phase: "packs",
      status: "phase-complete",
      nextEligibleMs: 2 * GC_GRACE_MS,
    });
    expect(store.read(fresh)).not.toBeNull();
  });
});

describe("sweep and on-demand tree projections", () => {
  it("keeps projections downward-closed when a page sweeps a child before its parent", async () => {
    const storage = new SqliteTestStorage();
    let now = 1_800_000_000_000;
    const open = () =>
      new Workspace({
        storage,
        git: createGit(),
        now: () => now,
        defaultGitIdentity: { name: "Sweep Fixture", email: "sweep@example.com" },
      });
    const workspace = open();
    await workspace.git.init({ dir: "/repo" });
    workspace.filesystem.writeFiles([{ path: "/repo/kept.txt", bytes: utf8.encode("kept\n") }]);
    await workspace.git.add({ dir: "/repo", paths: ["kept.txt"] });
    await workspace.git.commit({ dir: "/repo", message: "kept" });
    const db = new TestDatabase(storage);
    const database = new SqliteGitDatabase(db);
    const row = database.findCheckout("/repo");
    if (row === null) throw new Error("checkout is missing");
    const store = database.openCheckout(row).shared;

    // An unreachable parent and child, the child first in the sweep's OID order.
    let attempt = 0;
    const objects = () => {
      const blobData = utf8.encode(`swept ${attempt}\n`);
      const childData = serializeTree([
        { mode: MODE_FILE, name: "f", oid: hashObject("blob", blobData) },
      ]);
      const child = hashObject("tree", childData);
      const parentData = serializeTree([{ mode: "40000", name: "d", oid: child }]);
      return { blobData, childData, child, parentData, parent: hashObject("tree", parentData) };
    };
    let fixture = objects();
    while (fixture.child.localeCompare(fixture.parent) >= 0) {
      attempt++;
      fixture = objects();
    }
    const { blobData, childData, child, parentData, parent } = fixture;
    store.write("blob", blobData);
    store.write("tree", childData);
    store.write("tree", parentData);

    const maintain = async () => (await open().git.maintenance({ dir: "/repo" })).phase;
    for (let calls = 0; ; calls++) {
      if (calls === 100) throw new Error("maintenance did not finish");
      const result = await open().git.maintenance({ dir: "/repo" });
      if (result.status === "complete") break;
    }
    now += GC_GRACE_MS + 1;
    while ((await maintain()) !== "loose") {
      // Advance roots and mark of the run that may delete the nominated objects.
    }
    expect(store.has(parent)).toBe(true);
    // One object per page: the child goes in a page of its own, the parent stays.
    while (store.has(child)) advanceMaintenanceSweep(store, { nowMs: now, pageRows: 1 });
    expect(store.has(parent)).toBe(true);

    // The run is interrupted: the parent becomes reachable, and a fetch brings the child back.
    const revived = store.write(
      "commit",
      serializeCommit({
        tree: parent,
        parent: [],
        author: { name: "A", email: "a@example.com", timestamp: 1, timezoneOffset: 0 },
        committer: { name: "A", email: "a@example.com", timestamp: 1, timezoneOffset: 0 },
        message: "revived\n",
      }),
    );
    store.setRef("refs/heads/revived", revived);
    await store.packs.ingest(
      slices(
        packOf([
          { type: "blob", data: blobData },
          { type: "tree", data: childData },
        ]),
        4096,
      ),
    );

    expect([...store.walkTree(parent)]).toEqual([
      { path: "d/f", mode: MODE_FILE, oid: hashObject("blob", blobData) },
    ]);
    storage.db.close();
  });
});
