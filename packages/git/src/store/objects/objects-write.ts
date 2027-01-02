import { blob, ownedBytes } from "@kompjutr/sqlite";
import pako from "pako";
import { toHex } from "../../common/bytes.js";
import { CorruptError, GitError } from "../../common/errors.js";
import { hashObject, type ObjectType, objectHeader } from "../../common/objects.js";
import { Sha1 } from "../../common/sha1.js";
import { deflate } from "../../common/zlib.js";
import { bumpRepositorySourceGeneration } from "../core/source-generation.js";
import { insertCommitCaches, prepareCommitCache } from "../trees/commits.js";
import { ensureTreeClosure } from "../trees/tree-closure.js";
import { indexSeededTreeSource } from "../trees/tree-index.js";
import { freshenObjects } from "./objects-freshen.js";
import { fulfillLoosePromises } from "./objects-promises.js";
import { hasReusableObject } from "./objects-query.js";
import {
  OBJECT_CHUNK,
  type ObjectWriteContext,
  requireCommitCacheWrites,
  requireStorableObjectSize,
  STREAM_CHUNK,
} from "./objects-shared.js";

export function writeObject(
  context: ObjectWriteContext,
  type: ObjectType,
  data: Uint8Array,
): string {
  requireStorableObjectSize(type, data.length);
  const oid = hashObject(type, data);
  const commitEntry =
    type === "commit" ? prepareCommitCache({ repoId: context.repoId, oid, data }) : undefined;
  if (hasReusableObject(context, type, oid)) {
    freshenObjects(context, [oid]);
    if (commitEntry !== undefined) {
      requireCommitCacheWrites(insertCommitCaches(context.db, [commitEntry]), 1);
    }
    return oid;
  }
  const storedData = deflate(data);
  context.db.transactionSync(() => {
    if (type === "blob") fulfillLoosePromises(context.db, context.repoId, [oid]);
    context.db.run(
      "INSERT OR REPLACE INTO git_objects (repo_id, oid, type, size) VALUES (?, ?, ?, ?)",
      context.repoId,
      oid,
      type,
      data.length,
    );
    bumpRepositorySourceGeneration(context.db, context.repoId);
    context.db.run(
      "DELETE FROM git_object_chunks WHERE repo_id = ? AND oid = ?",
      context.repoId,
      oid,
    );
    for (let seq = 0, offset = 0; offset < storedData.length; seq++, offset += OBJECT_CHUNK) {
      context.db.run(
        "INSERT INTO git_object_chunks (repo_id, oid, seq, data) VALUES (?, ?, ?, ?)",
        context.repoId,
        oid,
        seq,
        blob(storedData.subarray(offset, offset + OBJECT_CHUNK)),
      );
    }
    if (type === "tree") {
      const subtrees = indexSeededTreeSource(
        context.db,
        {
          repoId: context.repoId,
          treeOid: oid,
          objectSize: data.length,
        },
        [data],
      );
      ensureTreeClosure(context.db, context.repoId, context.trees, subtrees);
    }
    if (commitEntry !== undefined) {
      requireCommitCacheWrites(insertCommitCaches(context.db, [commitEntry]), 1);
    }
  });
  context.cacheKeys.markLoose();
  // The cache outlives this call, so it owns its bytes; the caller may reuse `data`.
  context.objects.set(context.cacheKeys.objectCacheKey(oid), { type, data: ownedBytes(data) });
  return oid;
}

export function writeObjectStream(
  context: ObjectWriteContext,
  type: ObjectType,
  size: number,
  chunks: () => Iterable<Uint8Array>,
): string {
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new GitError("EINVAL", "streamed object size must be a safe nonnegative integer");
  }
  requireStorableObjectSize(type, size);
  const hash = new Sha1().update(objectHeader(type, size));
  const commitData = type === "commit" ? new Uint8Array(size) : undefined;
  let hashed = 0;
  for (const chunk of chunks()) {
    if (hashed + chunk.length <= size) commitData?.set(chunk, hashed);
    hashed += chunk.length;
    hash.update(chunk);
  }
  if (hashed !== size) {
    throw new CorruptError(`streamed ${hashed} bytes for a ${type} declared as ${size}`);
  }
  const oid = toHex(hash.digest());
  const commitEntry =
    commitData === undefined
      ? undefined
      : prepareCommitCache({ repoId: context.repoId, oid, data: commitData });
  if (hasReusableObject(context, type, oid)) {
    freshenObjects(context, [oid]);
    if (commitEntry !== undefined) {
      requireCommitCacheWrites(insertCommitCaches(context.db, [commitEntry]), 1);
    }
    return oid;
  }

  const rows: Uint8Array[] = [];
  const deflater = new pako.Deflate({ chunkSize: STREAM_CHUNK });
  deflater.onData = (chunk) => {
    if (!(chunk instanceof Uint8Array))
      throw new CorruptError("deflate produced a non-binary chunk");
    rows.push(chunk);
  };

  context.db.transactionSync(() => {
    if (type === "blob") fulfillLoosePromises(context.db, context.repoId, [oid]);
    context.db.run(
      "INSERT OR REPLACE INTO git_objects (repo_id, oid, type, size) VALUES (?, ?, ?, ?)",
      context.repoId,
      oid,
      type,
      size,
    );
    bumpRepositorySourceGeneration(context.db, context.repoId);
    context.db.run(
      "DELETE FROM git_object_chunks WHERE repo_id = ? AND oid = ?",
      context.repoId,
      oid,
    );
    let seq = 0;
    const drain = (): void => {
      for (const row of rows) {
        context.db.run(
          "INSERT INTO git_object_chunks (repo_id, oid, seq, data) VALUES (?, ?, ?, ?)",
          context.repoId,
          oid,
          seq++,
          blob(row),
        );
      }
      rows.length = 0;
    };
    const storageChunks = function* (): Generator<Uint8Array> {
      const storageHash = new Sha1().update(objectHeader(type, size));
      let streamed = 0;
      for (const chunk of chunks()) {
        const offset = streamed;
        streamed += chunk.length;
        if (streamed > size) throw new CorruptError(`stream changed after hashing ${oid}`);
        commitData?.set(chunk, offset);
        storageHash.update(chunk);
        deflater.push(chunk, false);
        if (deflater.err !== 0) throw new CorruptError(`deflate failed: ${deflater.msg}`);
        drain();
        yield chunk;
      }
      deflater.push(new Uint8Array(0), true);
      if (deflater.err !== 0) throw new CorruptError(`deflate failed: ${deflater.msg}`);
      drain();
      if (streamed !== size || toHex(storageHash.digest()) !== oid) {
        throw new CorruptError(`stream changed after hashing ${oid}`);
      }
    };
    const storage = storageChunks();
    if (type === "tree") {
      const subtrees = indexSeededTreeSource(
        context.db,
        {
          repoId: context.repoId,
          treeOid: oid,
          objectSize: size,
        },
        storage,
      );
      ensureTreeClosure(context.db, context.repoId, context.trees, subtrees);
    } else {
      for (const _chunk of storage) {
        // Storage and hashing advance together without retaining the object.
      }
    }
    if (commitEntry !== undefined) {
      requireCommitCacheWrites(insertCommitCaches(context.db, [commitEntry]), 1);
    }
  });
  context.cacheKeys.markLoose();
  return oid;
}
