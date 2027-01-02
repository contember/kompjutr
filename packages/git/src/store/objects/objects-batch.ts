import { blob, ownedBytes } from "@kompjutr/sqlite";
import { concat } from "../../common/bytes.js";
import { CorruptError, GitError } from "../../common/errors.js";
import { hashObject, type ObjectType } from "../../common/objects.js";
import { deflate } from "../../common/zlib.js";
import type { ObjectBatch, ObjectBatchOptions, OwnedObjectBatch } from "../core/contracts.js";
import { isThenableResult } from "../core/json-pages.js";
import { bumpRepositorySourceGeneration } from "../core/source-generation.js";
import { completePackEntriesSql } from "../pack/canonical.js";
import { insertCommitCaches, prepareCommitCache } from "../trees/commits.js";
import { ensureTreeClosure } from "../trees/tree-closure.js";
import { indexSeededTreeSources } from "../trees/tree-index.js";
import { freshenObjects } from "./objects-freshen.js";
import { fulfillLoosePromises } from "./objects-promises.js";
import {
  type ChunkPayload,
  COMMIT_STAGE_SOURCE_BYTES,
  DEFAULT_OBJECT_FLUSH,
  OBJECT_CHUNK,
  OBJECT_PAYLOAD,
  type ObjectBatchContext,
  requireCommitCacheWrites,
  requireStorableObjectSize,
  type StagedObject,
} from "./objects-shared.js";

export function createObjectWriteBatch(
  context: ObjectBatchContext,
  options: ObjectBatchOptions,
  mutate: (body: () => void) => void = (body) => body(),
): OwnedObjectBatch {
  const payloadBytes = options.payloadBytes ?? OBJECT_PAYLOAD;
  const flushEvery = options.flushEvery ?? DEFAULT_OBJECT_FLUSH;
  // Keyed by oid: a tree build re-emits identical subtrees, and one
  // (oid, seq) may appear at most once in a payload.
  const staged = new Map<string, StagedObject>();
  let bytes = 0;
  let commitBytes = 0;
  let active = true;
  const requireActive = (): void => {
    if (!active) throw new GitError("EINVAL", "object batch is disposed");
  };
  const clear = (): void => {
    staged.clear();
    bytes = 0;
    commitBytes = 0;
  };
  const flush = (): void => {
    requireActive();
    if (staged.size === 0) return;
    try {
      mutate(() => flushObjects(context, [...staged.values()], payloadBytes));
    } finally {
      clear();
    }
  };
  return {
    write: (type: ObjectType, data: Uint8Array): string => {
      requireActive();
      try {
        requireStorableObjectSize(type, data.length);
        const oid = hashObject(type, data);
        if (staged.has(oid)) return oid;
        const storedData = deflate(data);
        const object: StagedObject = { oid, type, size: data.length, storedData };
        if (type === "tree") object.treeData = ownedBytes(data);
        if (type === "commit") {
          const commitEntry = prepareCommitCache({ repoId: context.repoId, oid, data });
          object.commitEntry = commitEntry;
        }
        const nextBytes = bytes + storedData.length + (object.treeData?.length ?? 0);
        const nextCommitBytes = commitBytes + (object.commitEntry?.objectSize ?? 0);
        staged.set(oid, object);
        bytes = nextBytes;
        commitBytes = nextCommitBytes;
        // After staging, never before: an object's chunks and its metadata
        // row have to land in the same flush, whatever its size.
        if (
          bytes >= payloadBytes ||
          commitBytes >= COMMIT_STAGE_SOURCE_BYTES ||
          staged.size >= flushEvery
        ) {
          flush();
        }
        return oid;
      } catch (error) {
        clear();
        throw error;
      }
    },
    flush,
    dispose: (): void => {
      if (!active) return;
      clear();
      active = false;
    },
  };
}

export function writeObjects<T>(
  context: ObjectBatchContext,
  body: (batch: ObjectBatch) => T,
  options: ObjectBatchOptions,
): T {
  const batch = createObjectWriteBatch(context, options);
  try {
    const result = body(batch);
    if (isThenableResult(result)) {
      void Promise.resolve(result).catch(() => {});
      throw new GitError("EINVAL", "object batch callback must be synchronous");
    }
    batch.flush();
    return result;
  } finally {
    batch.dispose();
  }
}

function flushObjects(
  context: ObjectBatchContext,
  staged: StagedObject[],
  payloadBytes: number,
): void {
  const byOid = new Map(staged.map((object) => [object.oid, object]));
  const commitEntries = staged.flatMap((object) =>
    object.commitEntry === undefined ? [] : [object.commitEntry],
  );
  const meta = JSON.stringify(
    staged.map((object) => ({ o: object.oid, t: object.type, s: object.size })),
  );
  let wroteLoose = false;
  context.db.transactionSync(() => {
    fulfillLoosePromises(
      context.db,
      context.repoId,
      staged.filter((object) => object.type === "blob").map((object) => object.oid),
    );
    const fresh: StagedObject[] = [];
    // A packed commit or tag is stored again, as in `hasReusableObject`.
    for (const row of context.db.iterate(
      `INSERT INTO git_objects (repo_id, oid, type, size)
       SELECT ?, json_extract(j.value, '$.o'), json_extract(j.value, '$.t'),
              json_extract(j.value, '$.s')
         FROM json_each(?) j
        WHERE json_extract(j.value, '$.t') IN ('commit', 'tag') OR NOT EXISTS (
          SELECT 1 ${completePackEntriesSql("?", "json_extract(j.value, '$.o')")}
        )
       ON CONFLICT(repo_id, oid) DO NOTHING
       RETURNING oid`,
      context.repoId,
      meta,
      context.repoId,
    )) {
      if (typeof row.oid !== "string") {
        throw new CorruptError("object metadata insert returned an invalid oid");
      }
      const object = byOid.get(row.oid);
      if (object === undefined) {
        throw new CorruptError("object metadata insert returned an unknown oid");
      }
      fresh.push(object);
      byOid.delete(row.oid);
    }
    freshenObjects(context, [...byOid.keys()]);
    if (fresh.length === 0) {
      requireCommitCacheWrites(insertCommitCaches(context.db, commitEntries), commitEntries.length);
      return;
    }
    wroteLoose = true;
    bumpRepositorySourceGeneration(context.db, context.repoId);

    const payloads: ChunkPayload[] = [{ parts: [], length: 0, rows: [] }];
    for (const object of fresh) {
      const storedData = object.storedData;
      for (let seq = 0, offset = 0; offset < storedData.length; seq++, offset += OBJECT_CHUNK) {
        const part = storedData.subarray(offset, offset + OBJECT_CHUNK);
        let current = payloads[payloads.length - 1]!;
        if (current.length > 0 && current.length + part.length > payloadBytes) {
          current = { parts: [], length: 0, rows: [] };
          payloads.push(current);
        }
        // `a` is a 1-based byte offset: substr() counts bytes over a BLOB.
        current.rows.push({ o: object.oid, q: seq, a: current.length + 1, n: part.length });
        current.parts.push(part);
        current.length += part.length;
      }
    }

    const oids = JSON.stringify(fresh.map((object) => object.oid));
    // The transaction keeps metadata invisible until all chunks and parsed
    // tree rows are ready, while RETURNING replaces a separate probe.
    context.db.run(
      "DELETE FROM git_object_chunks WHERE repo_id = ? AND oid IN (SELECT value FROM json_each(?))",
      context.repoId,
      oids,
    );
    for (const payload of payloads) {
      context.db.run(
        `INSERT INTO git_object_chunks (repo_id, oid, seq, data)
         SELECT ?, json_extract(j.value, '$.o'), json_extract(j.value, '$.q'),
                substr(?, json_extract(j.value, '$.a'), json_extract(j.value, '$.n'))
           FROM json_each(?) j
          WHERE true
         ON CONFLICT(repo_id, oid, seq) DO UPDATE SET data = excluded.data`,
        context.repoId,
        blob(concat(payload.parts)),
        JSON.stringify(payload.rows),
      );
    }
    const subtrees = indexSeededTreeSources(
      context.db,
      fresh.flatMap((object) => {
        if (object.type !== "tree" || object.treeData === undefined) return [];
        return [
          {
            repoId: context.repoId,
            treeOid: object.oid,
            objectSize: object.size,
            chunks: [object.treeData],
          },
        ];
      }),
    );
    ensureTreeClosure(context.db, context.repoId, context.trees, subtrees);
    requireCommitCacheWrites(insertCommitCaches(context.db, commitEntries), commitEntries.length);
  });
  if (wroteLoose) context.cacheKeys.markLoose();
}
