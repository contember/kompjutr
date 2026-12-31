import type { ObjectDatabaseContext } from "./objects-shared.js";

/**
 * Restart the grace period of objects a caller writes again, as Git freshens the
 * mtime. Nothing names them yet, so maintenance could otherwise delete one between
 * the write and the ref or index entry that follows it.
 */
export function freshenObjects(context: ObjectDatabaseContext, oids: readonly string[]): void {
  if (oids.length === 0) return;
  const payload = JSON.stringify(oids);
  context.db.run(
    `DELETE FROM git_loose_gc_candidates
      WHERE repo_id = ? AND oid IN (SELECT value FROM json_each(?))`,
    context.repoId,
    payload,
  );
  context.db.run(
    `DELETE FROM git_pack_gc_candidates
      WHERE repo_id = ? AND pack_id IN (
        SELECT candidate.pack_id FROM json_each(?) written
         CROSS JOIN git_pack_entries candidate
            ON candidate.repo_id = ? AND candidate.oid = written.value
      )`,
    context.repoId,
    payload,
    context.repoId,
  );
}
