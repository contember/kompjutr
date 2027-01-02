import { bumpMaintenanceRootEpoch } from "../maintenance/control.js";
import { canonicalPackEntrySql } from "../pack/canonical.js";
import { type ObjectDatabaseContext, OID_PROBE_PAGE } from "./objects-shared.js";

/**
 * Delete candidate rows. An object that is recent again is a root of the run in progress, which
 * has to start over: it may be about to delete what the object names.
 */
function restartGrace(context: ObjectDatabaseContext, sql: string, bindings: unknown[]): void {
  context.db.transactionSync(() => {
    let restarted = false;
    for (const _row of context.db.iterate(`${sql} RETURNING 1 AS restarted`, ...bindings)) {
      restarted = true;
    }
    if (restarted) bumpMaintenanceRootEpoch(context.db, context.repoId);
  });
}

/**
 * Restart the grace period of objects a caller writes again, as Git freshens the
 * mtime. Nothing names them yet, so maintenance could otherwise delete one between
 * the write and the ref or index entry that follows it. Of several packs only the
 * canonical holder counts, so that a redundant one is still reclaimed.
 */
export function freshenObjects(context: ObjectDatabaseContext, oids: readonly string[]): void {
  if (oids.length === 0) return;
  const payload = JSON.stringify(oids);
  restartGrace(
    context,
    `DELETE FROM git_loose_gc_candidates
      WHERE repo_id = ? AND oid IN (SELECT value FROM json_each(?))`,
    [context.repoId, payload],
  );
  restartGrace(
    context,
    `DELETE FROM git_pack_gc_candidates
      WHERE repo_id = ? AND pack_id IN (
        SELECT (SELECT pack_id FROM (${canonicalPackEntrySql("?", "written.value")}))
          FROM json_each(?) written
      )`,
    [context.repoId, context.repoId, payload],
  );
}

/**
 * Freshen `tree` and everything it names, for a caller who reuses the tree without writing
 * its parts again. A live root does not prove live content: a new commit reuses subtrees and
 * blobs that were already unreachable. False when maintenance counts down on something and
 * the tree is not projected, so that what it names is unknown.
 */
export function freshenTree(context: ObjectDatabaseContext, tree: string): boolean {
  const { db, repoId } = context;
  const counting = db.one<{ loose: number; packed: number; projected: number }>(
    `SELECT EXISTS (SELECT 1 FROM git_loose_gc_candidates WHERE repo_id = ?) AS loose,
            EXISTS (SELECT 1 FROM git_pack_gc_candidates WHERE repo_id = ?) AS packed,
            EXISTS (SELECT 1 FROM git_tree_sources
                     WHERE repo_id = ? AND tree_oid = ? AND complete = 1) AS projected`,
    repoId,
    repoId,
    repoId,
    tree,
  );
  if (counting === undefined || counting.loose + counting.packed === 0) return true;
  if (counting.projected === 0) return false;
  const named = `WITH RECURSIVE named(oid, is_tree) AS (
      SELECT ?, 1
      UNION
      SELECT entry.oid, entry.mode IN ('40000', '040000')
        FROM named
        CROSS JOIN git_tree_sources source
        CROSS JOIN git_tree_entries entry
       WHERE named.is_tree = 1
         AND source.repo_id = ? AND source.tree_oid = named.oid
         AND entry.source_key = source.source_key AND entry.mode <> '160000'
    )`;
  if (counting.loose === 1) {
    restartGrace(
      context,
      `${named} DELETE FROM git_loose_gc_candidates
        WHERE repo_id = ? AND oid IN (SELECT oid FROM named)`,
      [tree, repoId, repoId],
    );
  }
  if (counting.packed === 1) {
    restartGrace(
      context,
      `${named} DELETE FROM git_pack_gc_candidates
        WHERE repo_id = ? AND pack_id IN (
          SELECT (SELECT pack_id FROM (${canonicalPackEntrySql("?", "named.oid")})) FROM named
        )`,
      [tree, repoId, repoId, repoId],
    );
  }
  return true;
}

/** Freshen a list of any length. It costs one read where maintenance counts down on nothing. */
export function freshenNamedObjects(context: ObjectDatabaseContext, oids: readonly string[]): void {
  if (oids.length === 0) return;
  const counting = context.db.scalar<number>(
    `SELECT EXISTS (SELECT 1 FROM git_loose_gc_candidates WHERE repo_id = ?)
         OR EXISTS (SELECT 1 FROM git_pack_gc_candidates WHERE repo_id = ?)`,
    context.repoId,
    context.repoId,
  );
  if (counting !== 1) return;
  for (let from = 0; from < oids.length; from += OID_PROBE_PAGE) {
    freshenObjects(context, oids.slice(from, from + OID_PROBE_PAGE));
  }
}
