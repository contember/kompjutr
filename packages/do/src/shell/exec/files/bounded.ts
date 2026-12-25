// The filesystem as commands see it: counted, and without the paths that lead nowhere.

import { filesystemError } from "../../../fs/errors.js";
import type {
  ContentSearchOptions,
  ContentSearchPage,
  CopyBatch,
  CopyEntry,
  CopyOptions,
  DirectoryLocation,
  Dirent,
  DiscoverFilesOptions,
  DiscoverFilesPage,
  Filesystem,
  GlobOptions,
  GlobPage,
  HandleReadBatch,
  ListOptions,
  ListPage,
  ReadBatch,
  ReadOptions,
  RealPath,
  RegularFileHandle,
  RemoveOptions,
  ScanEntry,
  ScanOptions,
  Stat,
  StreamWriteOptions,
  TouchOptions,
  WriteEntry,
  WriteOptions,
} from "../../../fs/types.js";
import {
  CommandStoppedError,
  DEFAULT_RETAINED_BYTES,
  type Limits,
  RetainedBudget,
  ShellLimitError,
} from "./budget.js";
import type { WorkingDirectory } from "./directory.js";
import { Residences } from "./residences.js";
import { refuseUnreachable, unreachableCode } from "./unreachable.js";

/** Read as an empty, read-only file; writing it as an operand still fails. */
export const DEV_NULL = "/dev/null";

function devNullStat(): Stat {
  return {
    type: "file",
    mode: 0o666,
    size: 0,
    mtime: 0,
    ino: 0,
    nlink: 1,
    rev: 0,
    target: null,
    contentId: null,
  };
}

/** Whether nothing is there, as opposed to a loop of links, which is an error of its own. */
function leadsNowhere(path: string): boolean {
  const code = unreachableCode(path);
  if (code === "ELOOP") refuseUnreachable(path);
  return code !== null;
}

/** What every view of one run's filesystem shares. */
interface Ledger {
  operations: number;
  readonly residences: Residences;
  /** Where the run started, until something may have moved it. */
  start: WorkingDirectory | null;
  /** The last directory `climb` looked up, until a name on the way may have changed. */
  climbed: { readonly path: string; readonly real: RealPath } | null;
  /** Whether a name was removed or given to something else, a link perhaps. */
  replaced: boolean;
}

/**
 * The filesystem, with every call counted against `maxOperations`.
 *
 * Only the surface commands actually use is exposed. A command that wants
 * something else has to be given it here, which is the point: the set of
 * things a command can do to the database stays visible in one file.
 * `/dev/null` is served here, without a query, so every command reads it.
 */
export class BoundedFs {
  readonly #ledger: Ledger;
  readonly #signal: AbortSignal | null;
  readonly retained: RetainedBudget;

  constructor(
    private readonly fs: Filesystem,
    private readonly limits: Limits,
    shared?: {
      readonly retained: RetainedBudget;
      readonly ledger: Ledger;
      readonly signal: AbortSignal;
    },
  ) {
    this.retained =
      shared?.retained ?? new RetainedBudget(limits.maxRetainedBytes ?? DEFAULT_RETAINED_BYTES);
    this.#ledger = shared?.ledger ?? {
      operations: 0,
      residences: new Residences(),
      start: null,
      climbed: null,
      replaced: false,
    };
    this.#signal = shared?.signal ?? null;
  }

  /** The same budgets through a view whose every call fails once `signal` aborts. */
  until(signal: AbortSignal): BoundedFs {
    return new BoundedFs(this.fs, this.limits, {
      retained: this.retained,
      ledger: this.#ledger,
      signal: this.#signal === null ? signal : AbortSignal.any([this.#signal, signal]),
    });
  }

  get operations(): number {
    return this.#ledger.operations;
  }

  get residences(): Residences {
    return this.#ledger.residences;
  }

  /** The directory the run starts in, looked up at the latest before one is moved or removed. */
  startIn(directory: WorkingDirectory): void {
    this.#ledger.start = directory;
  }

  /** Call after an injected command, which may have moved or removed anything. */
  displaced(): void {
    this.#ledger.climbed = null;
    this.#ledger.replaced = true;
    this.residences.changedAnywhere();
  }

  /** Call before anything that may move or remove a directory. */
  settle(): void {
    const start = this.#ledger.start;
    this.#ledger.start = null;
    start?.path(this);
  }

  /** As `settle`, before a link may go. One known by its inode is found after that too. */
  settleUnknown(): void {
    if (this.#ledger.start?.identity() === null) this.settle();
  }

  get hasReplaced(): boolean {
    return this.#ledger.replaced;
  }

  /** The directory a path leads to once the run is over, so it is not charged. */
  leadsTo(path: string): number | null {
    return this.fs.directory(path)?.inode ?? null;
  }

  get readBudget(): number {
    return Math.min(this.limits.readBudget, this.retained.max);
  }

  get maxRetainedBytes(): number {
    return this.retained.max;
  }

  /** Count one call, unless one of its paths leads nowhere. */
  #enter(paths: readonly string[]): void {
    for (const path of paths) refuseUnreachable(path);
    this.#charge();
  }

  #charge(): void {
    if (this.#signal?.aborted === true) throw new CommandStoppedError();
    this.#ledger.operations++;
    if (this.#ledger.operations > this.limits.maxOperations) {
      throw new ShellLimitError(
        "operations",
        `exceeded ${this.limits.maxOperations} filesystem operations`,
      );
    }
  }

  directory(at: string | number, near?: string): DirectoryLocation | null {
    if (typeof at === "string" && unreachableCode(at) !== null) return null;
    this.#charge();
    return this.fs.directory(at, near);
  }

  /** `realpath` of the way to a `..`: a glob's names all share one. */
  climb(path: string): RealPath {
    const known = this.#ledger.climbed;
    if (known?.path === path) return known.real;
    const real = this.realpath(path);
    this.#ledger.climbed = { path, real };
    return real;
  }

  realpath(path: string): RealPath {
    this.#enter([path]);
    return this.fs.realpath(path);
  }

  stat(path: string): Stat | null {
    if (path === DEV_NULL) return devNullStat();
    if (leadsNowhere(path)) return null;
    this.#charge();
    return this.fs.stat(path);
  }

  statTarget(path: string): Stat | null {
    if (path === DEV_NULL) return devNullStat();
    if (leadsNowhere(path)) return null;
    this.#charge();
    return this.fs.statTarget(path);
  }

  readFile(path: string): Uint8Array {
    if (path === DEV_NULL) return new Uint8Array();
    this.#enter([path]);
    return this.fs.readFile(path);
  }

  readRange(path: string, offset: number, length: number): Uint8Array {
    if (path === DEV_NULL) return new Uint8Array();
    this.#enter([path]);
    return this.fs.readRange(path, offset, length);
  }

  readdir(path: string): Dirent[] {
    this.#enter([path]);
    return this.fs.readdir(path);
  }

  scan(root: string, options: ScanOptions): ScanEntry[] {
    if (leadsNowhere(root)) return [];
    this.#charge();
    return this.fs.scan(root, options);
  }

  discoverFiles(
    root: RealPath,
    pattern: string,
    options?: DiscoverFilesOptions,
  ): DiscoverFilesPage {
    this.#charge();
    return this.fs.discoverFiles(root, pattern, options);
  }

  discoverFilesContaining(
    root: RealPath,
    pattern: string,
    needle: Uint8Array,
    options?: ContentSearchOptions,
  ): ContentSearchPage {
    this.#charge();
    return this.fs.discoverFilesContaining(root, pattern, needle, options);
  }

  readFileHandles(
    handles: readonly RegularFileHandle[],
    options?: { budget?: number },
  ): HandleReadBatch {
    this.#charge();
    return this.fs.readFileHandles(handles, options);
  }

  readFiles(paths: readonly string[], options?: ReadOptions): ReadBatch {
    // Neither is asked of the store: `/dev/null` is empty, and what leads nowhere is missing.
    const served = (path: string): boolean => path === DEV_NULL || leadsNowhere(path);
    const others = paths.filter((path) => !served(path));
    if (others.length === paths.length) {
      this.#charge();
      return this.fs.readFiles(paths, options);
    }
    const batch: ReadBatch =
      others.length === 0 ? { files: new Map(), remaining: [] } : this.readFiles(others, options);
    if (paths.includes(DEV_NULL)) batch.files.set(DEV_NULL, new Uint8Array());
    // `remaining` is the end of the caller's own list, so what was taken out belongs in it.
    let from = paths.length;
    for (let left = batch.remaining.length; left > 0; ) if (!served(paths[--from] ?? "")) left--;
    return { files: batch.files, remaining: paths.slice(from) };
  }

  glob(root: string, pattern: string, options?: { limit?: number }): string[] {
    if (leadsNowhere(root)) return [];
    this.#charge();
    return this.fs.glob(root, pattern, options);
  }

  globPage(root: string, pattern: string, options?: GlobOptions): GlobPage {
    if (leadsNowhere(root)) return { paths: [], next: null };
    this.#charge();
    return this.fs.globPage(root, pattern, options);
  }

  listEntries(root: string, options?: ListOptions): ListPage {
    if (leadsNowhere(root)) return { items: [], next: null };
    this.#charge();
    return this.fs.listEntries(root, options);
  }

  writeFiles(entries: readonly WriteEntry[], options?: WriteOptions): void {
    this.#enter(entries.map((entry) => entry.path));
    this.#ledger.climbed = null;
    this.fs.writeFiles(entries, options);
  }

  copyFiles(entries: readonly CopyEntry[], options?: CopyOptions): CopyBatch {
    this.settleUnknown();
    this.#ledger.climbed = null;
    this.#ledger.replaced = true;
    // Copying /dev/null reads it: the destination becomes an empty file.
    const fromNull = entries.filter((entry) => entry.source === DEV_NULL);
    if (fromNull.length === 0) {
      this.#enter(entries.flatMap((entry) => [entry.source, entry.destination]));
      return this.fs.copyFiles(entries, options);
    }
    const emptied = fromNull.map(({ destination }): WriteEntry => {
      const entry = { path: destination, bytes: new Uint8Array() };
      const found = options?.inPlace === true ? this.stat(destination) : null;
      if (found?.type === "symlink") {
        throw filesystemError("ELOOP", "the copy would replace a symbolic link", destination);
      }
      return found === null ? entry : { ...entry, mode: found.mode };
    });
    this.writeFiles(emptied);
    return {
      copied: fromNull.length,
      remaining: entries.filter((entry) => entry.source !== DEV_NULL),
    };
  }

  touchFiles(paths: readonly string[], options?: TouchOptions): void {
    this.#enter(paths);
    this.fs.touchFiles(paths, options);
  }

  writeFileStream(
    path: string,
    chunks: Iterable<Uint8Array>,
    options?: StreamWriteOptions,
  ): number {
    this.#enter([path]);
    return this.fs.writeFileStream(path, chunks, options);
  }

  makeDirectories(paths: readonly string[]): void {
    this.#enter(paths);
    this.fs.makeDirectories(paths);
  }

  removeFiles(paths: readonly string[], options?: RemoveOptions): void {
    for (const path of paths) refuseUnreachable(path);
    // Without `recursive: false` an empty directory goes as well.
    const mayDisplace = options?.recursive !== false;
    if (mayDisplace) this.settle();
    else this.settleUnknown();
    this.#charge();
    this.#ledger.climbed = null;
    this.#ledger.replaced = true;
    this.fs.removeFiles(paths, options);
    if (mayDisplace) this.residences.changed(paths);
  }

  /**
   * Remove what a failing command staged. Uncharged, so a command that ran
   * out of operations can still leave nothing hidden behind.
   */
  discardStaged(paths: readonly string[]): void {
    this.#ledger.climbed = null;
    this.fs.removeFiles(paths, { recursive: true, force: true });
  }

  rename(oldPath: string, newPath: string): void {
    for (const path of [oldPath, newPath]) refuseUnreachable(path);
    this.settle();
    this.#charge();
    this.#ledger.climbed = null;
    this.#ledger.replaced = true;
    this.fs.rename(oldPath, newPath);
    this.residences.renamed(oldPath, newPath, (inode, near) => this.directory(inode, near));
  }

  readlink(path: string): string {
    this.#enter([path]);
    return this.fs.readlink(path);
  }

  symlink(target: string, path: string): void {
    this.#enter([path]);
    this.fs.symlink(target, path);
  }

  link(existingPath: string, newPath: string): void {
    this.#enter([existingPath, newPath]);
    this.fs.link(existingPath, newPath);
  }

  chmod(path: string, mode: number): void {
    this.#enter([path]);
    this.fs.chmod(path, mode);
  }

  rmdir(path: string): void {
    refuseUnreachable(path);
    this.settle();
    this.#charge();
    this.#ledger.climbed = null;
    this.fs.rmdir(path);
    this.residences.changed([path]);
  }
}
