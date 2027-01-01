import { canonicalPackEntrySql } from "../pack/canonical.js";
import type { ObjectDatabaseContext } from "./objects-shared.js";

/**
 * Restart the grace period of objects a caller writes again, as Git freshens the
 * mtime. Nothing names them yet, so maintenance could otherwise delete one between
 * the write and the ref or index entry that follows it. Of several packs only the
 * canonical holder counts, so that a redundant one is still reclaimed.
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
        SELECT (SELECT pack_id FROM (${canonicalPackEntrySql("?", "written.value")}))
          FROM json_each(?) written
      )`,
    context.repoId,
    context.repoId,
    payload,
  );
}

/** Whether maintenance counts down on `oid`, so that what it names needs freshening too. */
export function awaitsCollection(context: ObjectDatabaseContext, oid: string): boolean {
  return (
    context.db.scalar(
      `SELECT EXISTS (SELECT 1 FROM git_loose_gc_candidates WHERE repo_id = ? AND oid = ?)
           OR EXISTS (SELECT 1 FROM git_pack_gc_candidates WHERE repo_id = ? AND pack_id = (
                SELECT pack_id FROM (${canonicalPackEntrySql("?", "?")})))`,
      context.repoId,
      oid,
      context.repoId,
      context.repoId,
      oid,
    ) === 1
  );
}
