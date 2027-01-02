// Git keeps what a recent unreachable object names, whatever its own age: a commit just
// written may name an old parent, and no ref names the commit yet. So before a run deletes
// anything, it also walks from every unreachable object whose grace has not elapsed. What that
// walk finds carries ROOT_RECENT. It is not deleted, and its own countdown goes on, so it goes
// together with the last recent object that names it.

import type { SqlDatabase } from "@kompjutr/sqlite";
import { CorruptError } from "../../../common/errors.js";
import { expectSafeInteger, int, RowShape, text } from "../../../common/rows.js";
import { parseRecentCursor, ROOT_RECENT } from "../roots/root-contracts.js";
import { canonicalMarkSql, sweepCutoff } from "../sweep/sweep-shared.js";
import type { RunState } from "./reachability-contracts.js";

const SEED_PAGE = 128;
const LOOSE_ROW = new RowShape({ oid: text() });
const PACK_ROW = new RowShape({ pack_id: int(0) });
const ENTRY_ROW = new RowShape({ offset: int(0), oid: text() });

/** Whether the sweep would delete anything if it kept only reachable objects. */
function sweepHasVictim(db: SqlDatabase, run: RunState): boolean {
  const cutoff = sweepCutoff(run.startedMs);
  return (
    db.scalar<unknown>(
      `SELECT /* maintenance-sweep-victim */ EXISTS (
         SELECT 1 FROM git_loose_gc_candidates gc_candidate
          WHERE gc_candidate.repo_id = ? AND gc_candidate.unreachable_since_ms <= ?
            AND NOT EXISTS (
              SELECT 1 FROM git_maintenance_objects mark
               WHERE mark.repo_id = gc_candidate.repo_id AND mark.run_id = ?
                 AND mark.oid = gc_candidate.oid
            )
       ) OR EXISTS (
         SELECT 1 FROM git_pack_gc_candidates gc_candidate
          WHERE gc_candidate.repo_id = ? AND gc_candidate.unreachable_since_ms <= ?
            AND NOT ${canonicalMarkSql("gc_candidate", "reachable")}
       )`,
      run.repoId,
      cutoff,
      run.runId,
      run.repoId,
      cutoff,
      run.runId,
    ) === 1
  );
}

function looseSeeds(db: SqlDatabase, run: RunState, after: string): string[] {
  const oids: string[] = [];
  for (const row of db.iterate(
    `SELECT /* maintenance-recent-loose */ object.oid
       FROM git_objects object
       LEFT JOIN git_loose_gc_candidates gc_candidate
         ON gc_candidate.repo_id = object.repo_id AND gc_candidate.oid = object.oid
      WHERE object.repo_id = ? AND object.oid > ?
        AND (gc_candidate.oid IS NULL OR gc_candidate.unreachable_since_ms > ?)
        AND NOT EXISTS (
          SELECT 1 FROM git_maintenance_objects mark
           WHERE mark.repo_id = object.repo_id AND mark.run_id = ? AND mark.oid = object.oid
        )
      ORDER BY object.oid COLLATE BINARY LIMIT ?`,
    run.repoId,
    after,
    sweepCutoff(run.startedMs),
    run.runId,
    SEED_PAGE,
  )) {
    oids.push(LOOSE_ROW.decode(row).oid);
  }
  return oids;
}

/** The next complete pack that holds nothing reachable and whose grace has not elapsed. */
function nextRecentPack(db: SqlDatabase, run: RunState, after: number): number | null {
  const row = db.one<Record<string, unknown>>(
    `SELECT /* maintenance-recent-pack */ pack.pack_id
       FROM git_pack_meta pack
       LEFT JOIN git_pack_gc_candidates gc_candidate
         ON gc_candidate.repo_id = pack.repo_id AND gc_candidate.pack_id = pack.pack_id
      WHERE pack.repo_id = ? AND pack.pack_id > ? AND pack.state = 'complete'
        AND (gc_candidate.pack_id IS NULL OR gc_candidate.unreachable_since_ms > ?)
        AND NOT ${canonicalMarkSql("pack", "reachable")}
      ORDER BY pack.pack_id LIMIT 1`,
    run.repoId,
    after,
    sweepCutoff(run.startedMs),
    run.runId,
  );
  return row === undefined ? null : PACK_ROW.decode(row).pack_id;
}

function packSeeds(db: SqlDatabase, repoId: number, packId: number, after: number) {
  const oids: string[] = [];
  let offset = after;
  for (const row of db.iterate(
    `SELECT /* maintenance-recent-pack-entries */ offset, oid FROM git_pack_entries
      WHERE repo_id = ? AND pack_id = ? AND offset > ? ORDER BY offset LIMIT ?`,
    repoId,
    packId,
    after,
    SEED_PAGE,
  )) {
    const entry = ENTRY_ROW.decode(row);
    oids.push(entry.oid);
    offset = entry.offset;
  }
  return { oids, offset };
}

function publishSeeds(
  db: SqlDatabase,
  run: RunState,
  oids: readonly string[],
  cursorText: string,
  cursorOrdinal: number | null,
): RunState {
  let inserted = 0;
  for (const _row of db.iterate(
    `INSERT INTO git_maintenance_objects
       (repo_id, run_id, oid, source_mask, expanded, shallow_boundary, edge_cursor)
     SELECT ?, ?, value, ${ROOT_RECENT}, 0, 0, 0 FROM json_each(?)
     WHERE true
     ON CONFLICT(repo_id, run_id, oid) DO NOTHING
     RETURNING oid`,
    run.repoId,
    run.runId,
    JSON.stringify(oids),
  )) {
    inserted++;
  }
  const row = db.one<Record<string, unknown>>(
    `UPDATE git_maintenance_runs
        SET cursor_text = ?, cursor_ordinal = ?, queued_objects = queued_objects + ?
      WHERE repo_id = ? AND run_id = ? AND phase = 'mark'
      RETURNING queued_objects`,
    cursorText,
    cursorOrdinal,
    inserted,
    run.repoId,
    run.runId,
  );
  if (row === undefined) throw new CorruptError("maintenance recent roots lost their run");
  const queuedObjects = expectSafeInteger(
    row.queued_objects,
    0,
    Number.MAX_SAFE_INTEGER,
    "maintenance queued count",
  );
  return { ...run, cursorText, cursorOrdinal, queuedObjects };
}

/**
 * Queue one page of recent unreachable objects once the queue is empty. Null when none is left,
 * or when the sweep has nothing to delete and the walk would decide nothing.
 */
export function seedRecentRoots(db: SqlDatabase, run: RunState): RunState | null {
  const cursor = parseRecentCursor(run);
  if (cursor === null && !sweepHasVictim(db, run)) return null;
  if (cursor === null || cursor.kind === "loose") {
    const oids = looseSeeds(db, run, cursor?.oid ?? "");
    const last = oids.at(-1);
    if (last !== undefined) return publishSeeds(db, run, oids, last, null);
  }
  let packId = -1;
  if (cursor?.kind === "pack") {
    packId = cursor.packId;
    const { oids, offset } = packSeeds(db, run.repoId, packId, cursor.offset);
    if (oids.length > 0) return publishSeeds(db, run, oids, String(offset), packId);
  }
  for (;;) {
    const next = nextRecentPack(db, run, packId);
    if (next === null) return null;
    packId = next;
    const { oids, offset } = packSeeds(db, run.repoId, packId, -1);
    if (oids.length > 0) return publishSeeds(db, run, oids, String(offset), packId);
  }
}
