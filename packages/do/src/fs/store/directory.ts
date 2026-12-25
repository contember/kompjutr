// Where a directory is: by a path that leads to it, or by its inode, which keeps
// naming it after a rename and never names another one.

import type { SqlDatabase } from "../../db/db.js";
import { hasErrorCode } from "../errors.js";
import { isCanonicalPath } from "../path.js";
import type { DirectoryLocation } from "../types.js";
import { type PathResolver, storedRealPath } from "./resolve.js";

const locateBy = (key: string): string => `SELECT d.path AS path, d.inode AS inode,
       coalesce(up.inode, d.inode) AS parent
  FROM fs_paths d
  JOIN fs_nodes n ON n.inode = d.inode
  LEFT JOIN fs_paths up ON up.path = d.parent
 WHERE d.${key} = ? AND n.type = 'dir'`;

const BY_PATH = locateBy("path");
const BY_INODE = locateBy("inode");

/** The directory at an inode, or where a path leads through its links; null for anything else. */
export function directoryAt(
  db: SqlDatabase,
  resolver: Pick<PathResolver, "realpath">,
  at: string | number,
): DirectoryLocation | null {
  let row: { path: string; inode: number; parent: number } | undefined;
  if (typeof at === "number") row = db.one(BY_INODE, at);
  else {
    // A stored name has no link on its way, so what is found by it needs no resolving.
    row = isCanonicalPath(at) ? db.one(BY_PATH, at) : undefined;
    if (row === undefined) {
      const real = leadsTo(() => resolver.realpath(at));
      if (real === null || real === at) return null;
      row = db.one(BY_PATH, real);
    }
  }
  if (row === undefined) return null;
  return { path: storedRealPath(row.path), inode: row.inode, parent: row.parent };
}

/** A path that leads nowhere reads as null, whatever stands in its way. */
export function leadsTo<T>(resolve: () => T): T | null {
  try {
    return resolve();
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "ELOOP"].some((code) => hasErrorCode(error, code))) return null;
    throw error;
  }
}
