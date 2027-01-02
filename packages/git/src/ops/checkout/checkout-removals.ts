// Checkout removes obsolete paths while the tree/index join streams. Only
// count-capped roots outlive a window: the prune directory map and the roots
// `restoreStructure` found replaced. Which directories became empty is read
// from the worktree once the removed leaves are gone. A cap that fires
// mid-stream relies on the caller's transaction to undo earlier windows.

import { GitError } from "../../common/errors.js";
import { relativeTo } from "../../common/paths.js";
import { comparePaths } from "../../common/streams.js";
import type { IndexSink } from "../../store/index.js";
import type { Repository } from "../repository/repository.js";
import type { Worktree } from "../worktree/worktree.js";
import { walkWorktreeEntriesStream } from "../worktree/worktree-io.js";
import {
  planWorktreeRemovalBatches,
  type ReplacedIndexPaths,
  WorktreeRemovalBatcher,
} from "./checkout-structure.js";
import { CHECKOUT_PRUNE_PATHS, CHECKOUT_WINDOW_ROWS } from "./checkout-support.js";

export interface CheckoutPrunePlan {
  batches: string[][];
}

export interface CheckoutRemovalScope {
  /** Paths `restoreStructure` already replaced; their index rows still go. */
  replaced: ReplacedIndexPaths;
  maxWorktreeRows: number | undefined;
  excludeRoots: string[];
  relativeExcludeRoots: string[];
  keepDirectories: readonly string[];
}

export class CheckoutRemovalStream {
  readonly #repo: Repository;
  readonly #worktree: Worktree;
  readonly #sink: IndexSink;
  readonly #scope: CheckoutRemovalScope;
  readonly #batcher: WorktreeRemovalBatcher;
  readonly #directories = new Map<string, boolean>();
  #pendingIndexRows = 0;

  constructor(repo: Repository, worktree: Worktree, sink: IndexSink, scope: CheckoutRemovalScope) {
    this.#repo = repo;
    this.#worktree = worktree;
    this.#sink = sink;
    this.#scope = scope;
    this.#batcher = new WorktreeRemovalBatcher(repo.root);
  }

  /** Git leaves the directory of a dropped gitlink alone unless it is empty. */
  remove(path: string, gitlink = false): void {
    this.#recordParents(path);
    if (!gitlink && !this.#scope.replaced.has(path)) this.#removeFiles(this.#batcher.push(path));
    this.#sink.remove(path);
    this.#pendingIndexRows++;
    if (this.#pendingIndexRows === CHECKOUT_WINDOW_ROWS) this.#flushIndex();
  }

  /** Flush the last windows and plan the prune of directories the removals emptied. */
  finish(): CheckoutPrunePlan | undefined {
    this.#removeFiles(this.#batcher.take());
    this.#flushIndex();
    if (this.#directories.size === 0) return undefined;
    for (const root of this.#scope.relativeExcludeRoots) this.#markContents(root);
    for (const root of this.#scope.keepDirectories) {
      const path = relativeTo(this.#repo.root, root);
      if (path !== null) this.#markContents(path);
    }
    // Only a directory the walk saw can be pruned: a planned one may already
    // be gone, or stand as a file.
    const present = new Set<string>();
    for (const entry of walkWorktreeEntriesStream(this.#worktree, this.#repo.root, {
      excludeRoots: this.#scope.excludeRoots,
      includeIgnored: true,
      includeDirectories: true,
      maxScanRows: this.#scope.maxWorktreeRows,
    })) {
      if (entry.stat.type === "dir" && this.#directories.has(entry.path)) {
        present.add(entry.path);
        continue;
      }
      this.#markContents(entry.path);
    }

    const roots: string[] = [];
    const prunes = (directory: string): boolean =>
      present.has(directory) && this.#directories.get(directory) === false;
    for (const directory of this.#directories.keys()) {
      if (!prunes(directory)) continue;
      const slash = directory.lastIndexOf("/");
      if (slash >= 0 && prunes(directory.slice(0, slash))) continue;
      roots.push(directory);
    }
    roots.sort(comparePaths);
    return { batches: planWorktreeRemovalBatches(this.#repo, roots) };
  }

  #recordParents(path: string): void {
    let slash = path.lastIndexOf("/");
    while (slash > 0) {
      const directory = path.slice(0, slash);
      if (this.#directories.has(directory)) return;
      if (this.#directories.size >= CHECKOUT_PRUNE_PATHS) {
        throw new GitError(
          "E2BIG",
          `checkout directory-prune state exceeds ${CHECKOUT_PRUNE_PATHS} paths`,
        );
      }
      this.#directories.set(directory, false);
      slash = directory.lastIndexOf("/");
    }
  }

  #markContents(path: string): void {
    let candidate = path;
    while (candidate !== "") {
      if (this.#directories.has(candidate)) this.#directories.set(candidate, true);
      const slash = candidate.lastIndexOf("/");
      candidate = slash < 0 ? "" : candidate.slice(0, slash);
    }
  }

  #removeFiles(batch: string[] | undefined): void {
    if (batch === undefined) return;
    // A tracked file already deleted from disk is already where checkout wants it.
    this.#worktree.removeFiles(batch, { force: true });
  }

  #flushIndex(): void {
    if (this.#pendingIndexRows === 0) return;
    this.#sink.flush();
    this.#pendingIndexRows = 0;
  }
}

/** Drop the planned empty subtrees after tracked leaves are gone. */
export function pruneEmptyDirectories(worktree: Worktree, plan: CheckoutPrunePlan): void {
  for (const batch of plan.batches) worktree.removeFiles(batch, { recursive: true });
}
