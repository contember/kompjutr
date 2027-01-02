import type { SqlDatabase } from "@kompjutr/sqlite";
import { CorruptError, GitError, hasErrorCode } from "../../../common/errors.js";
import { expectSafeInteger } from "../../../common/rows.js";
import { booleanInteger, oidField } from "../../graph/semantic-codecs.js";
import type { ReachabilityObjectInfo } from "../../graph/semantic-contracts.js";
import { headerExpansion, treeExpansion } from "../../graph/semantic-expand.js";
import { requireObjectInfo } from "../../graph/semantic-headers.js";
import { TreeObjectReads } from "../../graph/semantic-tree-object.js";
import type { SharedRepoStore } from "../../index.js";
import { ROOT_RECENT } from "../roots/root-contracts.js";
import { expectPhase, expectRootsSettled, readMaintenanceRunView } from "../state/state-view.js";
import {
  MARK_EXPANSIONS_PER_CALL,
  type MaintenanceReachabilityProgress,
  type ObjectExpansion,
  type QueueObject,
  type RunState,
} from "./reachability-contracts.js";
import { publishExpansion } from "./reachability-publish.js";
import { seedRecentRoots } from "./reachability-recent.js";

function readRun(db: SqlDatabase, repoId: number): RunState {
  const run = readMaintenanceRunView(db, repoId);
  if (run === null) throw new GitError("ENOTFOUND", "maintenance run does not exist");
  expectRootsSettled(run);
  return run;
}

function initializeCounters(db: SqlDatabase, repoId: number, run: RunState): RunState {
  if (run.reachableObjects !== 0 || run.queuedObjects === 0) return run;
  // A repository without a reachable object queues recent ones only.
  if (run.cursorText !== null) return run;
  // Every queued root is reachable.
  const logical = run.queuedObjects;
  const updated = db.one<Record<string, unknown>>(
    `UPDATE git_maintenance_runs SET reachable_objects = ?
      WHERE repo_id = ? AND run_id = ? AND phase = 'mark'
        AND reachable_objects = 0 AND queued_objects = ?
      RETURNING repo_id, run_id, reachable_objects, queued_objects`,
    logical,
    repoId,
    run.runId,
    run.queuedObjects,
  );
  if (
    updated === undefined ||
    updated.repo_id !== repoId ||
    updated.run_id !== run.runId ||
    updated.reachable_objects !== logical ||
    updated.queued_objects !== run.queuedObjects
  ) {
    throw new CorruptError("maintenance root counters were not initialized atomically");
  }
  return { ...run, reachableObjects: logical };
}

function readNextObject(db: SqlDatabase, repoId: number, runId: number): QueueObject | null {
  let result: QueueObject | null = null;
  let previous: string | null = null;
  let rows = 0;
  // Seek the unexpanded frontier instead of rescanning its processed OID prefix.
  for (const row of db.iterate(
    `SELECT object.repo_id, object.run_id, object.oid, object.source_mask,
            object.expanded, object.shallow_boundary, object.edge_cursor, object.edge_offset
       FROM git_maintenance_objects object INDEXED BY git_maintenance_objects_queue
      WHERE object.repo_id = ? AND object.run_id = ? AND object.expanded = 0
      ORDER BY object.oid COLLATE BINARY LIMIT 2`,
    repoId,
    runId,
  )) {
    rows++;
    if (row.repo_id !== repoId || row.run_id !== runId) {
      throw new CorruptError("maintenance mark queue crossed run boundaries");
    }
    const oid = oidField(row.oid, "maintenance queued OID");
    const expanded = booleanInteger(row.expanded, "maintenance expanded marker");
    const shallowBoundary = booleanInteger(row.shallow_boundary, "maintenance shallow marker");
    if (expanded) {
      throw new CorruptError("maintenance queued object has inconsistent state");
    }
    const edgeCursor = expectSafeInteger(
      row.edge_cursor,
      0,
      Number.MAX_SAFE_INTEGER,
      "maintenance edge cursor",
    );
    if (previous !== null && oid <= previous) {
      throw new CorruptError("maintenance mark queue is not in deterministic order");
    }
    previous = oid;
    if (result === null) {
      result = {
        oid,
        sourceMask: expectSafeInteger(
          row.source_mask,
          0,
          Number.MAX_SAFE_INTEGER,
          "maintenance source mask",
        ),
        shallowBoundary,
        edgeCursor,
        edgeOffset:
          row.edge_offset === null
            ? null
            : expectSafeInteger(
                row.edge_offset,
                0,
                Number.MAX_SAFE_INTEGER,
                "maintenance edge offset",
              ),
      };
    }
  }
  if (rows > 2) throw new CorruptError("maintenance mark queue exceeded its sentinel");
  return result;
}

function finishMark(db: SqlDatabase, repoId: number, run: RunState): void {
  const row = db.one<Record<string, unknown>>(
    `UPDATE git_maintenance_runs
        SET phase = 'loose', cursor_text = NULL, cursor_ordinal = NULL
      WHERE repo_id = ? AND run_id = ? AND phase = 'mark' AND observed_root_epoch = ?
        AND NOT EXISTS (
          SELECT 1 FROM git_maintenance_objects object
           WHERE object.repo_id = ? AND object.run_id = ? AND object.expanded = 0
        )
      RETURNING repo_id, run_id, phase, reachable_objects, queued_objects`,
    repoId,
    run.runId,
    run.observedRootEpoch,
    repoId,
    run.runId,
  );
  if (
    row === undefined ||
    row.repo_id !== repoId ||
    row.run_id !== run.runId ||
    row.phase !== "loose" ||
    row.reachable_objects !== run.reachableObjects ||
    row.queued_objects !== run.queuedObjects
  ) {
    throw new CorruptError("maintenance mark completion was not published atomically");
  }
}

interface MarkGate {
  kind: "root-changed" | "complete" | "mark";
  run: RunState;
}

function openMarkRun(store: SharedRepoStore): MarkGate {
  const run = readRun(store.db, store.repoId);
  if (run.observedRootEpoch !== run.rootEpoch) return { kind: "root-changed", run };
  expectPhase(run, ["mark", "loose"], `maintenance reachability cannot advance phase ${run.phase}`);
  if (run.phase === "loose") return { kind: "complete", run };
  return { kind: "mark", run: initializeCounters(store.db, store.repoId, run) };
}

interface MarkExpansion {
  run: RunState;
  processedOid: string;
  discoveredObjects: number;
  /** The same tree at its next page, while its expansion is incomplete. */
  continuation: QueueObject | null;
}

/** An unreachable object that cannot be parsed names nothing; only a reachable one is a fault. */
function expandObject(
  store: SharedRepoStore,
  object: QueueObject,
  info: ReachabilityObjectInfo,
  trees: TreeObjectReads,
): ObjectExpansion {
  try {
    return info.type === "tree"
      ? treeExpansion(store.db, store, object, info, trees)
      : headerExpansion(store, object, info);
  } catch (error) {
    if ((object.sourceMask & ROOT_RECENT) === 0 || !hasErrorCode(error, "ECORRUPT")) throw error;
    return { edges: [], nextCursor: object.edgeCursor, nextOffset: null, complete: true };
  }
}

function expandNextMarkObject(
  store: SharedRepoStore,
  run: RunState,
  trees: TreeObjectReads,
  continuation: QueueObject | null,
): MarkExpansion | null {
  const object = continuation ?? readNextObject(store.db, store.repoId, run.runId);
  if (object === null) return null;
  if (run.queuedObjects === 0) {
    throw new CorruptError("maintenance queued count omitted an unexpanded mark");
  }
  const info = requireObjectInfo(store, object.oid);
  if (object.shallowBoundary && info.type !== "commit") {
    throw new CorruptError("maintenance shallow boundary is not a commit");
  }
  const expansion = expandObject(store, object, info, trees);
  const published = publishExpansion(store.db, store, run, object, expansion);
  return {
    run: {
      ...run,
      queuedObjects: published.queuedObjects,
      reachableObjects: published.reachableObjects,
    },
    processedOid: object.oid,
    discoveredObjects: published.discoveredObjects,
    continuation:
      info.type === "tree" && !expansion.complete
        ? { ...object, edgeCursor: expansion.nextCursor, edgeOffset: expansion.nextOffset }
        : null,
  };
}

function advanceMark(
  store: SharedRepoStore,
  expansionBudget: number,
): MaintenanceReachabilityProgress {
  if (!Number.isSafeInteger(store.repoId) || store.repoId < 1) {
    throw new GitError("EINVAL", "repository id must be a safe positive integer");
  }
  return store.db.transactionSync(() => {
    const gate = openMarkRun(store);
    let run = gate.run;
    if (gate.kind !== "mark") {
      return {
        runId: run.runId,
        status: gate.kind,
        processedOid: null,
        discoveredObjects: 0,
      };
    }
    let processedOid: string | null = null;
    let discoveredObjects = 0;
    const trees = new TreeObjectReads();
    // A paged tree keeps the budget until it completes; otherwise children that sort
    // below it would push its next page into a later call and a fresh object read.
    let continuation: QueueObject | null = null;
    for (let expansions = 0; expansions < expansionBudget; expansions++) {
      const expansion = expandNextMarkObject(store, run, trees, continuation);
      if (expansion === null) {
        const seeded = seedRecentRoots(store.db, run);
        if (seeded !== null) {
          run = seeded;
          continue;
        }
        // A call that expanded leaves the settled transition to the next one, as one step does.
        if (expansions > 0) break;
        finishMark(store.db, store.repoId, run);
        return {
          runId: run.runId,
          status: "complete",
          processedOid,
          discoveredObjects,
        };
      }
      run = expansion.run;
      processedOid = expansion.processedOid;
      discoveredObjects += expansion.discoveredObjects;
      continuation = expansion.continuation;
    }
    return {
      runId: run.runId,
      status: "progress",
      processedOid,
      discoveredObjects,
    };
  });
}

/** Advance one durable reachability edge page or the stable mark completion transition. */
export function advanceMaintenanceReachability(
  store: SharedRepoStore,
): MaintenanceReachabilityProgress {
  return advanceMark(store, 1);
}

/** Advance one bounded maintenance call: a fixed page budget of reachability expansions. */
export function advanceMaintenanceMark(store: SharedRepoStore): MaintenanceReachabilityProgress {
  return advanceMark(store, MARK_EXPANSIONS_PER_CALL);
}
