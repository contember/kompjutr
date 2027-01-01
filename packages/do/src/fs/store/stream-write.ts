// Atomic streamed writes for shell redirects. Content stays in bounded chunks;
// an upstream exception rolls the complete transaction back.

import { blob, type SqlDatabase } from "../../db/db.js";
import { filesystemError as fsError } from "../errors.js";
import { dirname, normalize } from "../path.js";
import { CHUNK_SIZE } from "../schema.js";
import type { RealPath } from "../types.js";
import { allocateInodes, bumpRev, currentRev } from "./meta.js";
import { recordSubtreeChanges } from "./subtree.js";

const DEFAULT_FILE_MODE = 0o644;

interface TargetRow {
  inode: unknown;
  type: unknown;
  size: unknown;
  rev: unknown;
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

const CURRENT_REV = "SELECT v FROM fs_meta WHERE k = 'rev'";

const targetSql = (path: string): string => `SELECT p.inode AS inode,
       n.type AS type,
       n.size AS size,
       (${CURRENT_REV}) AS rev,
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
  /** The revision of the filesystem the row was read at. */
  readonly rev: number;
}

function storedFile(row: TargetRow | undefined, path?: RealPath): StoredFile | null {
  if (row === undefined) return null;
  if (row.type === "dir") throw fsError("EISDIR", "cannot redirect to a directory", path);
  if (row.type !== "file") throw fsError("EINVAL", "redirect target is not a regular file", path);
  const expected = isSafeInteger(row.size) && row.size >= 0 ? Math.ceil(row.size / CHUNK_SIZE) : -1;
  if (
    !isSafeInteger(row.inode) ||
    row.inode < 1 ||
    !isSafeInteger(row.rev) ||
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
  return { inode: row.inode, size: row.size, rev: row.rev };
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
    if (end === null) throw changedMeanwhile(path);
    // As with a POSIX write of no bytes: the file, its times and its revision stay.
    if (append && existing !== null && written === 0) return inode;
    publish(db, inode, bumpRev(db), end, mtime);
    recordSubtreeChanges(db, existing === null ? { created: [path] } : { changedInPlace: [path] });
    return inode;
  });
}

export interface OpenedFile {
  readonly inode: number;
  /** Which names may be written through; by default every one. */
  readonly shown?: (path: string) => boolean;
}

/**
 * The same write to a file opened before, found by its inode. Without a name it is
 * gone: the chunks are consumed, and nothing is stored.
 */
export function writeOpenedFile(
  db: SqlDatabase,
  { inode, shown = () => true }: OpenedFile,
  chunks: Iterable<Uint8Array>,
  append: boolean,
  mtime: number,
): number {
  if (!Number.isSafeInteger(mtime)) throw fsError("EINVAL", "mtime must be a safe integer");
  return db.transactionSync(() => {
    let name = nameOf(db, inode, shown);
    const existing = name === null ? null : storedFile(db.one<TargetRow>(BY_INODE, inode));
    if (existing !== null && !append) truncate(db, inode);
    // The producer may rename, remove or write the file between two chunks.
    const find = (): number | null => {
      name = nameOf(db, inode, shown);
      return name === null ? null : storedLength(db, inode);
    };
    const start = existing === null ? null : append ? existing.size : 0;
    const guard = { rev: existing?.rev ?? 0, find };
    const { end, written, rev } = writeChunks(db, inode, start, chunks, guard);
    if (existing === null || (append && written === 0)) return inode;
    const published = bumpRev(db);
    const size = published === rev + 1 ? end : find();
    const path = name ?? nameOf(db, inode, () => true);
    if (path === null) return inode;
    publish(db, inode, published, size ?? storedLength(db, inode), mtime);
    recordSubtreeChanges(db, { changedInPlace: [path] });
    return inode;
  });
}

function changedMeanwhile(path?: RealPath): Error {
  return fsError("EIO", "redirect target changed while it was written", path);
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

interface Guard {
  /** The revision at which the start was right. */
  readonly rev: number;
  /** Where the file ends now, or null once it is gone. */
  readonly find: () => number | null;
}

/**
 * Stores the chunks from `start` on, or drops them when it is null: the producer still
 * has to finish, its work and its status count. With a guard, a chunk is stored only
 * while the filesystem is as last seen; otherwise the end is looked up again.
 */
function writeChunks(
  db: SqlDatabase,
  inode: number,
  start: number | null,
  chunks: Iterable<Uint8Array>,
  guard?: Guard,
): { readonly end: number | null; readonly written: number; readonly rev: number } {
  let offset = start;
  let written = 0;
  let rev = guard?.rev ?? 0;
  for (const chunk of Array.isArray(chunks) ? inBlocks(chunks, start ?? 0) : chunks) {
    const bytes = requireBytes(chunk);
    written += bytes.length;
    let at = 0;
    while (offset !== null && at < bytes.length) {
      const length = Math.min(CHUNK_SIZE - (offset % CHUNK_SIZE), bytes.length - at);
      if (!Number.isSafeInteger(offset + length)) {
        throw fsError("EFBIG", "redirect target exceeds the safe file-size limit");
      }
      const piece = bytes.subarray(at, at + length);
      if (storePiece(db, inode, offset, piece, guard === undefined ? null : rev)) {
        offset += length;
        at += length;
        continue;
      }
      const current = currentRev(db);
      if (guard === undefined || current === rev) throw changedMeanwhile();
      rev = current;
      offset = guard.find();
    }
  }
  return { end: offset, written, rev };
}

/**
 * Joins a list, whose chunks are often single lines, into pieces as large as stored
 * chunks. Not for an iterator: its producer may look at the file between two chunks.
 */
function* inBlocks(chunks: readonly unknown[], start: number): Generator<Uint8Array> {
  let left = 0;
  for (const chunk of chunks) left += requireBytes(chunk).length;
  let block = new Uint8Array(Math.min(left, CHUNK_SIZE - (start % CHUNK_SIZE)));
  let filled = 0;
  for (const chunk of chunks) {
    const bytes = requireBytes(chunk);
    for (let at = 0; at < bytes.length; ) {
      const part = bytes.subarray(at, at + block.length - filled);
      block.set(part, filled);
      filled += part.length;
      at += part.length;
      if (filled < block.length) continue;
      yield block;
      left -= filled;
      block = new Uint8Array(Math.min(left, CHUNK_SIZE));
      filled = 0;
    }
  }
}

function requireBytes(chunk: unknown): Uint8Array {
  if (chunk instanceof Uint8Array) return chunk;
  throw fsError("EINVAL", "redirect stream yielded a non-byte chunk");
}

/** Returns false, storing nothing, when the file ends elsewhere or `rev` has passed. */
function storePiece(
  db: SqlDatabase,
  inode: number,
  offset: number,
  piece: Uint8Array,
  rev: number | null,
): boolean {
  const idx = Math.floor(offset / CHUNK_SIZE);
  const within = offset % CHUNK_SIZE;
  const stored =
    within === 0
      ? db.scalar(
          `INSERT INTO fs_chunks (inode, idx, bytes)
           SELECT ?, ?, ? WHERE coalesce(?, (${CURRENT_REV})) = (${CURRENT_REV})
           RETURNING 1`,
          inode,
          idx,
          blob(piece),
          rev,
        )
      : db.scalar(
          `UPDATE fs_chunks
              SET bytes = CAST(bytes || ? AS BLOB)
            WHERE inode = ? AND idx = ? AND length(bytes) = ?
              AND coalesce(?, (${CURRENT_REV})) = (${CURRENT_REV})
           RETURNING 1`,
          blob(piece),
          inode,
          idx,
          within,
          rev,
        );
  return stored !== undefined;
}

function publish(db: SqlDatabase, inode: number, rev: number, size: number, mtime: number): void {
  db.run(
    "UPDATE fs_nodes SET size = ?, mtime = ?, rev = ?, content_id = NULL WHERE inode = ?",
    size,
    mtime,
    rev,
    inode,
  );
}
