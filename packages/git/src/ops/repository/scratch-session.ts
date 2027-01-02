// One scratch index as its caller sees it. Most callers load a tree, add the whole
// worktree and write the result. Over HEAD's tree that only needs the paths the index
// tracker names, and the index rows are never stored. Any other use stores them first.

import { ObjectNotFoundError } from "../../common/errors.js";
import { isTreeMode } from "../../common/trees.js";
import { type IgnoreMatcher, loadIgnoreMatcher } from "../../ignore/index.js";
import type { IndexEntry, IndexSink, IndexStore } from "../../store/index.js";
import { sharedRepoStoreMutations, writeObjectsOwned } from "../../store/repository/shared.js";
import type { GitContext } from "../core/context.js";
import { replaySnapshotOwned } from "../replay/replay-snapshot.js";
import type { ReplaySnapshotOptions, ReplaySnapshotResult } from "../replay/replay-types.js";
import { type AddOptions, add, applyAdd } from "../staging/staging-add.js";
import { ignoredDirectoryTest, NestedRepositories } from "../staging/staging-add-nested.js";
import { treeAddSources } from "../staging/staging-add-tracker.js";
import { planSparseTreeBuild, writeSparseTreePlanInBatch } from "../tree/tree-build-sparse.js";
import { type ReadTreeOptions, readTreeOwned, writeTreeOwned } from "./plumbing.js";
import { treeOf } from "./reads.js";
import type { Repository } from "./repository.js";

/** A tree and what differs from it; null removes a path. */
interface PendingTree {
  tree: string;
  changes: Map<string, IndexEntry | null>;
}

const INDEX_DIRTY = 1;

export class ScratchIndexSession {
  #pending: PendingTree | null = null;

  constructor(
    private readonly context: GitContext,
    private readonly repo: Repository,
    private readonly index: IndexStore,
  ) {}

  readTree(options: ReadTreeOptions): void {
    this.#run(() => {
      const plain = options.empty !== true && options.updateWorktree !== true;
      if (!plain || typeof options.tree !== "string" || !this.#canDefer()) {
        if (options.updateWorktree === true) this.#store();
        readTreeOwned(this.repo, this.context.worktree, options, this.index);
        this.#pending = null;
        return;
      }
      const tree = treeOf(this.repo, this.repo.revParse(options.tree));
      // A commit trusts HEAD's objects, and freshening keeps maintenance from deleting what
      // the snapshot takes over unwritten. Any other tree gets the full write, which checks
      // the entries and freshens the trees.
      const objects = sharedRepoStoreMutations(this.repo.store).objectTableOwned();
      if (tree !== this.repo.headTree() || !objects.freshenTree(tree)) {
        this.#pending = null;
        readTreeOwned(this.repo, this.context.worktree, options, this.index);
        return;
      }
      this.#pending = { tree, changes: new Map() };
    });
  }

  add(options: AddOptions): void {
    this.#run(() => {
      if (this.#addDeferred(options)) return;
      this.#store();
      add(this.repo, this.context.worktree, options, this.context, this.index);
    });
  }

  writeTree(): string {
    return this.#run(() => {
      const tree = this.#writeDeferred();
      if (tree !== null) return tree;
      this.#store();
      return writeTreeOwned(this.repo, this.index);
    });
  }

  replaySnapshot(options: ReplaySnapshotOptions): ReplaySnapshotResult {
    this.#store();
    return replaySnapshotOwned(this.repo, this.index, options);
  }

  #run<T>(body: () => T): T {
    return this.repo.store.runScratchAwareOperation(body);
  }

  #canDefer(): boolean {
    const { sparseWorkspace, treeDirectories } = this.context;
    if (sparseWorkspace === undefined || treeDirectories === undefined) return false;
    return sparseWorkspace.readState(this.repo.checkout.checkoutId).available;
  }

  #addDeferred(options: AddOptions): boolean {
    const pending = this.#pending;
    if (pending === null || pending.changes.size > 0) return false;
    if (options.all !== true || options.force === true) return false;
    if ((options.excludeRoots?.length ?? 0) > 0) return false;
    const sources = treeAddSources(this.repo, this.context.sparseWorkspace, pending.tree);
    if (sources === null) return false;
    let loaded: IgnoreMatcher | undefined;
    const { worktree } = this.context;
    const ignores = (): IgnoreMatcher => {
      loaded ??= loadIgnoreMatcher(worktree, this.repo.root, {});
      return loaded;
    };
    // No gitlink lies above these paths: such a change has no sources here.
    const gitlinksAbove = () => new Map<string, string>();
    const isIgnored = ignoredDirectoryTest(ignores);
    const nested = new NestedRepositories(
      worktree,
      this.repo.root,
      gitlinksAbove,
      (directory) =>
        options.trackedOnly === true ||
        isIgnored(directory) ||
        isTreeMode(this.repo.resolveTreePath(pending.tree, directory)?.mode ?? ""),
      undefined,
    );
    nested.findIn(sources.worktree.map(({ path }) => path));
    applyAdd(
      this.repo,
      worktree,
      options,
      sources,
      undefined,
      false,
      (body) => body(changeSink(pending.changes)),
      { worktreeRows: 0 },
      ignores,
      gitlinksAbove,
      nested,
    );
    return true;
  }

  #writeDeferred(): string | null {
    const pending = this.#pending;
    const source = this.context.treeDirectories;
    if (pending === null || source === undefined) return null;
    const { store } = this.repo;
    if (pending.changes.size === 0) return pending.tree;
    // A file or link replaces the directory at its path, so nothing below it is rebuilt.
    const paths = [...pending.changes.keys()].filter(
      (path) => !isBelowEntry(path, pending.changes),
    );
    const index = [...pending.changes.values()].filter((entry) => entry !== null);
    const read = source.read({ repoId: store.repoId, treeOid: pending.tree, paths });
    if (!read.available) return null;
    const plan = planSparseTreeBuild(
      {
        available: true,
        baselineTreeOid: pending.tree,
        dirty: paths.map((path) => ({ path, flags: INDEX_DIRTY })),
        index,
        directories: read.directories,
      },
      pending.tree,
    );
    if (!plan.available) return null;
    const missing = store.missing(new Set(index.map((entry) => entry.oid)));
    if (missing[0] !== undefined) throw new ObjectNotFoundError(missing[0]);
    return store.db.transactionSync(() =>
      writeObjectsOwned(store, (batch) => writeSparseTreePlanInBatch(batch, plan)),
    );
  }

  /** Put the deferred tree and its changes into the index rows. */
  #store(): void {
    const pending = this.#pending;
    if (pending === null) return;
    readTreeOwned(this.repo, this.context.worktree, { tree: pending.tree }, this.index);
    this.index.indexApply((sink) => {
      for (const [path, entry] of pending.changes) if (entry === null) sink.remove(path);
      for (const entry of pending.changes.values()) if (entry !== null) sink.putReplacing(entry);
    });
    this.#pending = null;
  }
}

function changeSink(changes: Map<string, IndexEntry | null>): IndexSink {
  return {
    put: (entry) => changes.set(entry.path, entry),
    // Files a tree cannot hold beside the entry left the worktree, so they are changes too.
    putReplacing: (entry) => changes.set(entry.path, entry),
    remove: (path) => changes.set(path, null),
    flush() {},
  };
}

function isBelowEntry(path: string, changes: ReadonlyMap<string, unknown>): boolean {
  for (let slash = path.lastIndexOf("/"); slash > 0; slash = path.lastIndexOf("/", slash - 1)) {
    if (changes.get(path.slice(0, slash))) return true;
  }
  return false;
}
