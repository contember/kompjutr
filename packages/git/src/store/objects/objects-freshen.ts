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

/**
 * Whether maintenance counts down on `tree` or anything below it, so that a caller who
 * names the tree without writing it would lose a part. A live root does not prove live
 * content: a new commit reuses subtrees and blobs that were already unreachable.
 */
export function treeAwaitsCollection(context: ObjectDatabaseContext, tree: string): boolean {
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
  if (counting === undefined || counting.loose + counting.packed === 0) return false;
  if (counting.projected === 0) return true;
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
  const loose = db.scalar(
    `${named} SELECT EXISTS (SELECT 1 FROM named CROSS JOIN git_loose_gc_candidates candidate
        WHERE candidate.repo_id = ? AND candidate.oid = named.oid)`,
    tree,
    repoId,
    repoId,
  );
  if (loose === 1 || counting.packed === 0) return loose === 1;
  return (
    db.scalar(
      `${named} SELECT EXISTS (SELECT 1 FROM named WHERE EXISTS (
          SELECT 1 FROM git_pack_gc_candidates WHERE repo_id = ? AND pack_id = (
            SELECT pack_id FROM (${canonicalPackEntrySql("?", "named.oid")}))))`,
      tree,
      repoId,
      repoId,
      repoId,
    ) === 1
  );
}
