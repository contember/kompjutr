import { isOid } from "../../../common/bytes.js";
import { CorruptError } from "../../../common/errors.js";
import type { ObjectType } from "../../../common/objects.js";
import { isCanonicalGitPath } from "../../../common/paths.js";
import type { OperationRootPage } from "../../operations/operation-journal.js";
import { requireRefName } from "../../refs/ref-validation.js";

export const DEFAULT_PAGE_ROWS = 128;
export const MAX_PAGE_ROWS = 128;
export const MAINTENANCE_ROOT_EPOCH_DRIFTED = "maintenance roots changed after root discovery";

export const ROOT_REFS = 1;
export const ROOT_HEADS = 2;
export const ROOT_REFLOGS = 4;
export const ROOT_INDEX = 8;
export const ROOT_INDEX_BASELINE = 16;
export const ROOT_SHALLOW = 32;
export const ROOT_OPERATIONS = 64;
export const ROOT_TRANSFERS = 128;
/** Named by a recent unreachable object only: kept by the sweep, but not reachable. */
export const ROOT_RECENT = 256;

export type MaintenanceRootSource =
  | "refs"
  | "heads"
  | "reflogs"
  | "index"
  | "index-baseline"
  | "shallow"
  | "operations"
  | "transfers"
  | "done";

export type OperationRootPageReader = (
  checkoutId: number,
  cursor: number,
  limit: number,
) => OperationRootPage;

export interface AdvanceMaintenanceRootSnapshotOptions {
  repoId: number;
  nowMs: number;
  pageRows?: number;
  readOperationRootPage: OperationRootPageReader;
}

export interface MaintenanceRootSnapshotProgress {
  runId: number;
  rootSource: MaintenanceRootSource;
  complete: boolean;
  restarted: boolean;
}

export interface MaintenanceRootCursorState {
  phase: string;
  rootSource: MaintenanceRootSource;
  cursorCheckoutId: number | null;
  cursorText: string | null;
  cursorOrdinal: number | null;
}

export interface RootCandidate {
  oid: string;
  expectedType: ObjectType | null;
  optionalMissing: boolean;
}

export interface RootPage {
  candidates: RootCandidate[];
  cursorCheckoutId: number | null;
  cursorText: string | null;
  cursorOrdinal: number | null;
  hasMore: boolean;
}

export const ROOT_SOURCES: readonly MaintenanceRootSource[] = [
  "refs",
  "heads",
  "reflogs",
  "index",
  "index-baseline",
  "shallow",
  "operations",
  "transfers",
  "done",
];

export function isObjectType(value: unknown): value is ObjectType {
  return value === "blob" || value === "tree" || value === "commit" || value === "tag";
}

export type RecentCursor =
  | { kind: "loose"; oid: string }
  | { kind: "pack"; packId: number; offset: number };

/** The mark phase's place among recent unreachable objects; null before it gets to them. */
export function parseRecentCursor(
  run: Pick<MaintenanceRootCursorState, "cursorText" | "cursorOrdinal">,
): RecentCursor | null {
  const { cursorText, cursorOrdinal } = run;
  if (cursorText === null) {
    if (cursorOrdinal !== null) throw new CorruptError("recent root cursor lost its offset");
    return null;
  }
  if (cursorOrdinal === null) {
    if (!isOid(cursorText)) throw new CorruptError("recent loose root cursor is invalid");
    return { kind: "loose", oid: cursorText };
  }
  const offset = Number(cursorText);
  if (!/^[0-9]+$/.test(cursorText) || !Number.isSafeInteger(offset)) {
    throw new CorruptError("recent pack root cursor is invalid");
  }
  return { kind: "pack", packId: cursorOrdinal, offset };
}

/** Validate the phase-specific durable root cursor shape. */
export function validateMaintenanceRootCursor(run: MaintenanceRootCursorState): void {
  if (run.phase === "packs") {
    if (
      run.rootSource !== "done" ||
      run.cursorCheckoutId !== null ||
      run.cursorText !== null ||
      (run.cursorOrdinal !== null &&
        (!Number.isSafeInteger(run.cursorOrdinal) || run.cursorOrdinal < 0))
    ) {
      throw new CorruptError("maintenance pack sweep cursor is invalid");
    }
    return;
  }
  if (run.phase === "loose") {
    if (
      run.rootSource !== "done" ||
      run.cursorCheckoutId !== null ||
      run.cursorOrdinal !== null ||
      (run.cursorText !== null && !isOid(run.cursorText))
    ) {
      throw new CorruptError("maintenance loose sweep cursor is invalid");
    }
    return;
  }
  if (run.phase === "mark") {
    if (run.rootSource !== "done" || run.cursorCheckoutId !== null) {
      throw new CorruptError("maintenance mark cursor is invalid");
    }
    parseRecentCursor(run);
    return;
  }
  const none =
    run.cursorCheckoutId === null && run.cursorText === null && run.cursorOrdinal === null;
  if (run.phase !== "roots") {
    if (run.rootSource !== "done" || !none) {
      throw new CorruptError("completed maintenance roots retained a cursor");
    }
    return;
  }
  if (run.rootSource === "done") {
    throw new CorruptError("incomplete maintenance roots are marked done");
  }
  if (run.rootSource === "refs") {
    if (run.cursorCheckoutId !== null || run.cursorOrdinal !== null) {
      throw new CorruptError("ref root cursor has unrelated fields");
    }
    if (run.cursorText !== null) requireRefName(run.cursorText, "maintenance ref cursor", "stored");
    return;
  }
  if (run.rootSource === "heads" || run.rootSource === "index-baseline") {
    if (run.cursorText !== null || run.cursorOrdinal !== null) {
      throw new CorruptError("checkout root cursor has unrelated fields");
    }
    if (run.cursorCheckoutId !== null && run.cursorCheckoutId < 1) {
      throw new CorruptError("checkout root cursor is invalid");
    }
    return;
  }
  if (run.rootSource === "operations") {
    if (run.cursorText !== null) {
      throw new CorruptError("operation root cursor has unrelated fields");
    }
    if (run.cursorCheckoutId === null) {
      if (run.cursorOrdinal !== null) {
        throw new CorruptError("operation root cursor lost its checkout");
      }
      return;
    }
    if (run.cursorCheckoutId < 1 || run.cursorOrdinal === 0) {
      throw new CorruptError("operation root cursor is invalid");
    }
    return;
  }
  if (run.rootSource === "reflogs" || run.rootSource === "transfers") {
    if (run.cursorCheckoutId !== null || run.cursorText !== null) {
      throw new CorruptError("reflog root cursor has unrelated fields");
    }
    if (run.cursorOrdinal !== null && run.cursorOrdinal < 1) {
      throw new CorruptError("reflog root cursor is invalid");
    }
    return;
  }
  if (run.rootSource === "index") {
    if (none) return;
    if (
      run.cursorCheckoutId === null ||
      run.cursorCheckoutId < 1 ||
      run.cursorText === null ||
      !isCanonicalGitPath(run.cursorText) ||
      run.cursorOrdinal === null ||
      run.cursorOrdinal > 3
    ) {
      throw new CorruptError("index root cursor is invalid");
    }
    return;
  }
  if (run.cursorCheckoutId !== null || run.cursorOrdinal !== null) {
    throw new CorruptError("shallow root cursor has unrelated fields");
  }
  if (run.cursorText !== null && !isOid(run.cursorText)) {
    throw new CorruptError("shallow root cursor is invalid");
  }
}
