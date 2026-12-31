// What becomes of a file when some of its names now lead to another one.

import type { SqlDatabase } from "../../../db/db.js";
import { jsonBatches } from "./write-batches.js";

const RELINK = `UPDATE fs_nodes
   SET nlink = (SELECT count(*) FROM fs_paths p WHERE p.inode = fs_nodes.inode),
       rev = ?
 WHERE inode IN (SELECT value FROM json_each(?))
   AND EXISTS (SELECT 1 FROM fs_paths p WHERE p.inode = fs_nodes.inode)`;

const DELETE_CHUNKS = `DELETE FROM fs_chunks
 WHERE inode IN (SELECT value FROM json_each(?))
   AND NOT EXISTS (SELECT 1 FROM fs_paths p WHERE p.inode = fs_chunks.inode)`;

const DELETE_NODES = `DELETE FROM fs_nodes
 WHERE inode IN (SELECT value FROM json_each(?))
   AND NOT EXISTS (SELECT 1 FROM fs_paths p WHERE p.inode = fs_nodes.inode)`;

/** Recount the names of these inodes, and drop those left without one. */
export function settleReplacedInodes(db: SqlDatabase, inodes: Iterable<number>, rev: number): void {
  const items = Array.from(new Set(inodes), String);
  for (const batch of jsonBatches(
    items,
    items.map((item) => item.length),
  )) {
    db.run(RELINK, rev, batch);
    db.run(DELETE_CHUNKS, batch);
    db.run(DELETE_NODES, batch);
  }
}
