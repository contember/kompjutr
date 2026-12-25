// Atomic streamed writes for shell redirects. Content stays in bounded chunks;
// an upstream exception rolls the complete transaction back.

import { blob, type SqlDatabase } from "../../db/db.js";
import { filesystemError as fsError } from "../errors.js";
import { dirname, normalize } from "../path.js";
import { CHUNK_SIZE } from "../schema.js";
import type { RealPath } from "../types.js";
import { allocateInodes, bumpRev } from "./meta.js";
import { recordSubtreeChanges } from "./subtree.js";

const DEFAULT_FILE_MODE = 0o644;

interface TargetRow {
  inode: unknown;
  type: unknown;
  size: unknown;
  chunk_count: unknown;
  chunk_bytes: unknown;
  first_idx: unknown;
  last_idx: unknown;
  invalid_chunks: unknown;
}

interface ParentRow {
  path: unknown;
  type: unknown;
}

const targetSql = (path: string): string => `SELECT p.inode AS inode,
       n.type AS type,
       n.size AS size,
       count(c.idx) AS chunk_count,
       coalesce(sum(length(c.bytes)), 0) AS chunk_bytes,
       min(c.idx) AS first_idx,
       max(c.idx) AS last_idx,
       coalesce(sum(CASE
         WHEN c.idx IS NOT NULL
          AND (typeof(c.idx) <> 'integer'
            OR typeof(c.bytes) <> 'blob'
            OR c.idx < 0
            OR length(c.bytes) <> min(${CHUNK_SIZE}, n.size - c.idx * ${CHUNK_SIZE}))
         THEN 1 ELSE 0 END), 0) AS invalid_chunks
  FROM fs_paths p
  JOIN fs_nodes n ON n.inode = p.inode
  LEFT JOIN fs_chunks c ON c.inode = p.inode
 WHERE p.path = ${path}
 GROUP BY p.inode, n.type, n.size`;

const BY_PATH = targetSql("?");
/** Through one of its names, whichever: the others would multiply the counts. */
const BY_INODE = targetSql("(SELECT path FROM fs_paths WHERE inode = ? LIMIT 1)");

function isSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

interface StoredFile {
  readonly inode: number;
  readonly size: number;
}

function storedFile(row: TargetRow | undefined, path?: RealPath): StoredFile | null {
  if (row === undefined) return null;
  if (row.type === "dir") throw fsError("EISDIR", "cannot redirect to a directory", path);
  if (row.type !== "file") throw fsError("EINVAL", "redirect target is not a regular file", path);
  const expected = isSafeInteger(row.size) && row.size >= 0 ? Math.ceil(row.size / CHUNK_SIZE) : -1;
  if (
    !isSafeInteger(row.inode) ||
    row.inode < 1 ||
    !isSafeInteger(row.size) ||
    row.size < 0 ||
    !isSafeInteger(row.chunk_count) ||
    !isSafeInteger(row.chunk_bytes) ||
    !isSafeInteger(row.invalid_chunks) ||
    row.chunk_count !== expected ||
    row.chunk_bytes !== row.size ||
    row.invalid_chunks !== 0 ||
    (expected === 0
      ? row.first_idx !== null || row.last_idx !== null
      : row.first_idx !== 0 || row.last_idx !== expected - 1)
  ) {
    throw fsError("EIO", "redirect target has corrupt content", path);
  }
  return { inode: row.inode, size: row.size };
}

function requireParent(db: SqlDatabase, path: RealPath): void {
  const parent = dirname(path);
  const row = db.one<ParentRow>(
    `SELECT p.path AS path, n.type AS type
       FROM fs_paths p JOIN fs_nodes n ON n.inode = p.inode
      WHERE p.path = ?`,
    parent,
  );
  if (row === undefined) throw fsError("ENOENT", "redirect parent does not exist", path);
  if (typeof row.path !== "string" || normalize(row.path) !== row.path) {
    throw fsError("EIO", "redirect parent row is corrupt", path);
  }
  if (row.type !== "dir") throw fsError("ENOTDIR", "redirect parent is not a directory", path);
}

/** Write one file in one transaction and one logical revision. Returns its inode. */
export function writeFileStream(
  db: SqlDatabase,
  path: RealPath,
  chunks: Iterable<Uint8Array>,
  append: boolean,
  mtime: number,
): number {
  if (!Number.isSafeInteger(mtime)) throw fsError("EINVAL", "mtime must be a safe integer");
  requireParent(db, path);
  const existing = storedFile(db.one<TargetRow>(BY_PATH, path), path);

  return db.transactionSync(() => {
    const inode = existing?.inode ?? allocateInodes(db, 1);
    if (existing === null) {
      db.run(
        `INSERT INTO fs_nodes
           (inode, type, mode, mtime, size, rev, nlink, link_target, content_id)
         VALUES (?, 'file', ?, ?, 0, 0, 1, NULL, NULL)`,
        inode,
        DEFAULT_FILE_MODE,
        mtime,
      );
      db.run(
        "INSERT INTO fs_paths (path, parent, inode) VALUES (?, ?, ?)",
        path,
        dirname(path),
        inode,
      );
    } else if (!append) truncate(db, inode);

    const { end, written } = writeChunks(db, inode, append ? (existing?.size ?? 0) : 0, chunks);
    // As with a POSIX write of no bytes: the file, its times and its revision stay.
    if (append && existing !== null && written === 0) return inode;
    publish(db, inode, end, mtime);
    recordSubtreeChanges(db, existing === null ? { created: [path] } : { changedInPlace: [path] });
    return inode;
  });
}

export interface OpenedFile {
  readonly inode: number;
  /** Counts the changes to the filesystem, the producer's own included. */
  readonly changes: () => number;
  /** Which names may be written through; by default every one. */
  readonly shown?: (path: string) => boolean;
}

/**
 * The same write to a file opened before, found by its inode. Without a name it is
 * gone: the chunks are consumed, and nothing is stored.
 */
export function writeOpenedFile(
  db: SqlDatabase,
  { inode, changes, shown = () => true }: OpenedFile,
  chunks: Iterable<Uint8Array>,
  append: boolean,
  mtime: number,
): number {
  if (!Number.isSafeInteger(mtime)) throw fsError("EINVAL", "mtime must be a safe integer");
  return db.transactionSync(() => {
    let name = nameOf(db, inode, shown);
    const existing = name === null ? null : storedFile(db.one<TargetRow>(BY_INODE, inode));
    if (existing !== null && !append) truncate(db, inode);
    let seen = changes();
    // The producer may rename, remove or write the file between two chunks.
    const resume = (offset: number): number | null => {
      if (name === null || changes() === seen) return name === null ? null : offset;
      seen = changes();
      name = nameOf(db, inode, shown);
      return name === null ? null : storedLength(db, inode);
    };
    const { end, written } = writeChunks(
      db,
      inode,
      append ? (existing?.size ?? 0) : 0,
      chunks,
      resume,
    );
    if (existing === null || (append && written === 0)) return inode;
    const last = resume(end);
    const path = last === null ? nameOf(db, inode, () => true) : name;
    if (path === null) return inode;
    publish(db, inode, last ?? storedLength(db, inode), mtime);
    recordSubtreeChanges(db, { changedInPlace: [path] });
    return inode;
  });
}

function storedLength(db: SqlDatabase, inode: number): number {
  return db.scalar<number>("SELECT sum(length(bytes)) FROM fs_chunks WHERE inode = ?", inode) ?? 0;
}

function nameOf(db: SqlDatabase, inode: number, shown: (path: string) => boolean): string | null {
  for (const { path } of db.iterate("SELECT path FROM fs_paths WHERE inode = ?", inode)) {
    if (typeof path === "string" && shown(path)) return path;
  }
  return null;
}

function truncate(db: SqlDatabase, inode: number): void {
  db.run("DELETE FROM fs_chunks WHERE inode = ?", inode);
  // The producer may read this file inside the transaction; it sees it truncated, not corrupt.
  db.run("UPDATE fs_nodes SET size = 0, content_id = NULL WHERE inode = ?", inode);
}

/**
 * Stores the chunks from `start` on. `resume` tells before each one where to go on, or
 * null to drop it: the producer still has to finish, its work and its status count.
 */
function writeChunks(
  db: SqlDatabase,
  inode: number,
  start: number,
  chunks: Iterable<Uint8Array>,
  resume: (offset: number) => number | null = (offset) => offset,
): { readonly end: number; readonly written: number } {
  let offset = start;
  let written = 0;
  for (const chunk of chunks) {
    if (!(chunk instanceof Uint8Array)) {
      throw fsError("EINVAL", "redirect stream yielded a non-byte chunk");
    }
    const from = resume(offset);
    if (from === null) continue;
    offset = from;
    written += chunk.length;
    let at = 0;
    while (at < chunk.length) {
      const idx = Math.floor(offset / CHUNK_SIZE);
      const within = offset % CHUNK_SIZE;
      const length = Math.min(CHUNK_SIZE - within, chunk.length - at);
      if (!Number.isSafeInteger(offset + length)) {
        throw fsError("EFBIG", "redirect target exceeds the safe file-size limit");
      }
      const piece = blob(chunk.subarray(at, at + length));
      if (within === 0) {
        db.run("INSERT INTO fs_chunks (inode, idx, bytes) VALUES (?, ?, ?)", inode, idx, piece);
      } else {
        db.run(
          `UPDATE fs_chunks
              SET bytes = CAST(bytes || ? AS BLOB)
            WHERE inode = ? AND idx = ? AND length(bytes) = ?`,
          piece,
          inode,
          idx,
          within,
        );
      }
      offset += length;
      at += length;
    }
  }
  return { end: offset, written };
}

function publish(db: SqlDatabase, inode: number, size: number, mtime: number): void {
  db.run(
    "UPDATE fs_nodes SET size = ?, mtime = ?, rev = ?, content_id = NULL WHERE inode = ?",
    size,
    mtime,
    bumpRev(db),
    inode,
  );
}
