import { NotARepositoryError } from "../../common/errors.js";
import { normalizePath } from "../../common/paths.js";
import type { AuthCallback, GitHttpClient } from "../../protocol/transport.js";
import type {
  CommitTreeSnapshotSource,
  SelectedPathSource,
  SparseWorkspaceSource,
  TreeDirectorySource,
} from "../../store/core/contracts.js";
import type { SqliteGitDatabase } from "../../store/index.js";
import type { SparseIndexTracker } from "../../store/sparse/capability.js";
import { Repository } from "../repository/repository.js";
import type { Worktree } from "../worktree/worktree.js";

export interface GitIdentity {
  name: string;
  email: string;
}

export interface InitialWorktreeWriteOptions {
  mode?: number;
  contentId?: Uint8Array;
}

export interface InitialWorktreeSymlinkOptions {
  mode?: number;
  contentId?: Uint8Array;
}

/**
 * Cached in `git_index` as the entry's stat data. Each field must equal what
 * `GitContext.worktree.stat` later reports for the untouched path; a value
 * that a later edit can also produce hides that edit from status and add.
 */
export interface InitialWorktreeEntryStat {
  ino: number;
  mtime: number;
  rev: number;
}

export interface InitialWorktreeSession {
  writeSymlink(
    path: string,
    target: string,
    options?: InitialWorktreeSymlinkOptions,
  ): InitialWorktreeEntryStat;
  writeFile(
    path: string,
    bytes: Uint8Array,
    options?: InitialWorktreeWriteOptions,
  ): InitialWorktreeEntryStat;
  writeFileStream(
    path: string,
    size: number,
    chunks: Iterable<Uint8Array>,
    options?: InitialWorktreeWriteOptions,
  ): InitialWorktreeEntryStat;
}

export type InitialWorktreeResult<T> = { kind: "committed"; value: T } | { kind: "unavailable" };

/** Optional create-only bulk writer shared by clone and eligible first checkout. */
export interface InitialWorktreeWriter {
  /** True only when writes share the supplied native Git database transaction. */
  supportsDatabase?(database: SqliteGitDatabase): boolean;
  tryRun<T>(
    root: string,
    body: (session: InitialWorktreeSession) => T,
    afterClose?: (value: T) => unknown,
  ): InitialWorktreeResult<T>;
}

/** Everything the commands need that is not the repository itself. */
export interface GitContext {
  database: SqliteGitDatabase;
  worktree: Worktree;
  initialWorktree?: InitialWorktreeWriter;
  indexTracker?: SparseIndexTracker;
  sparseWorkspace?: SparseWorkspaceSource;
  selectedPaths?: SelectedPathSource;
  commitTrees?: CommitTreeSnapshotSource;
  treeDirectories?: TreeDirectorySource;
  http?: GitHttpClient;
  /** Reacquire credentials when a later read hydrates blobs from a promisor remote. */
  promisorAuth?: AuthCallback;
  promisorHeaders?: Record<string, string>;
  cliNetwork?: GitCliNetworkBinding;
  now: () => number;
  /** Minutes west of UTC, for commit timestamps. */
  timezoneOffset: () => number;
  defaultIdentity?: GitIdentity;
  /** Awaited during long ingest loops so the runtime can flush writes. */
  yieldNow?: () => Promise<void>;
}

export interface GitCliNetworkBinding {
  headers?: Record<string, string>;
  onAuth?: AuthCallback;
  signal?: () => AbortSignal | undefined;
}

export function openRepository(context: GitContext, dir = "/"): Repository {
  const row = context.database.findCheckout(normalizePath(dir));
  if (row === null) throw new NotARepositoryError(normalizePath(dir));
  return new Repository(context.database.openCheckout(row));
}

export function findRepository(context: GitContext, dir = "/"): Repository | null {
  const row = context.database.findCheckout(normalizePath(dir));
  return row === null ? null : new Repository(context.database.openCheckout(row));
}

/**
 * Roots of other repositories nested inside `root`. Their files belong to
 * them, so a working-tree walk has to stop there — the one thing a `.git`
 * directory used to signal for free.
 */
export function nestedRoots(context: GitContext, root: string): string[] {
  const base = normalizePath(root);
  const prefix = base === "/" ? "/" : `${base}/`;
  return context.database
    .listRoutingRoots()
    .filter((candidate) => candidate !== base && candidate.startsWith(prefix));
}
