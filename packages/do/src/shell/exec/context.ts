// What a command is handed, and the ceilings it runs under.
//
// Bounds are a property of the executor, not of the agent's discipline: an
// agent that forgets `| head` must still get a bounded result. Every command
// reaches the filesystem through `BoundedFs`, which counts the calls, so a
// pathological pattern cannot walk a million rows however the command is
// written.

import type {
  ContentSearchOptions,
  ContentSearchPage,
  CopyBatch,
  CopyEntry,
  CopyOptions,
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
} from "../../fs/types.js";
import type { ByteStream } from "./bytes.js";
import { absentAsNull, newName, ParentDirectories } from "./operand-path.js";
import type { WaitLedger } from "./waits.js";

const DEFAULT_RETAINED_BYTES = 16 * 1024 * 1024;

export interface Limits {
  /** Bytes of stdout before the result is marked truncated. */
  readonly maxOutputBytes: number;
  /** Filesystem calls one exec may make. */
  readonly maxOperations: number;
  /** Bytes per SQL statement, handed straight to the bulk reads. */
  readonly readBudget: number;
  /** Shell-owned intermediate bytes retained at once. Default 16 MiB. */
  readonly maxRetainedBytes?: number;
}

export const DEFAULT_LIMITS: Limits = {
  maxOutputBytes: 1_000_000,
  maxOperations: 10_000,
  readBudget: 1_500_000,
  maxRetainedBytes: DEFAULT_RETAINED_BYTES,
};

/** Raised when a ceiling is hit. Carries which one, so the message can say. */
export type ShellLimit = "arguments" | "nesting" | "operations" | "output" | "retained";

export class ShellLimitError extends Error {
  readonly limit: ShellLimit;

  constructor(limit: ShellLimit, message: string) {
    super(message);
    this.name = "ShellLimitError";
    this.limit = limit;
  }
}

/**
 * Raised by a filesystem call made after the command's stop signal fired, as
 * when `timeout` gave up on it: the work it would do no longer belongs to the run.
 */
export class CommandStoppedError extends Error {
  // Not an `E…` errno, so no command mistakes it for a filesystem error and carries on.
  readonly code = "COMMAND_STOPPED";

  constructor() {
    super("the command was stopped");
    this.name = "CommandStoppedError";
  }
}

/** Tracks live intermediate bytes. Callers release reservations as buffers leave scope. */
export class RetainedBudget {
  #held = 0;
  #peak = 0;

  constructor(readonly max: number) {
    if (!Number.isSafeInteger(max) || max < 1) {
      throw new ShellLimitError("retained", "maxRetainedBytes must be a positive safe integer");
    }
  }

  get available(): number {
    return this.max - this.#held;
  }

  get peak(): number {
    return this.#peak;
  }

  retain(bytes: number, label: string): () => void {
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      throw new ShellLimitError("retained", `${label} has an invalid retained size`);
    }
    if (this.#held + bytes > this.max) {
      throw new ShellLimitError(
        "retained",
        `${label} exceeds the ${this.max}-byte retained-memory limit`,
      );
    }
    this.#held += bytes;
    this.#peak = Math.max(this.#peak, this.#held);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#held -= bytes;
    };
  }
}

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

/**
 * The filesystem, with every call counted against `maxOperations`.
 *
 * Only the surface commands actually use is exposed. A command that wants
 * something else has to be given it here, which is the point: the set of
 * things a command can do to the database stays visible in one file.
 * `/dev/null` is served here, without a query, so every command reads it.
 */
export class BoundedFs {
  readonly #ledger: { operations: number };
  readonly #signal: AbortSignal | null;
  readonly retained: RetainedBudget;
  readonly parents: ParentDirectories;

  constructor(
    private readonly fs: Filesystem,
    private readonly limits: Limits,
    shared?: {
      readonly retained: RetainedBudget;
      readonly ledger: { operations: number };
      readonly signal: AbortSignal;
      readonly parents: ParentDirectories;
    },
  ) {
    this.retained =
      shared?.retained ?? new RetainedBudget(limits.maxRetainedBytes ?? DEFAULT_RETAINED_BYTES);
    this.#ledger = shared?.ledger ?? { operations: 0 };
    this.#signal = shared?.signal ?? null;
    this.parents = shared?.parents ?? new ParentDirectories();
  }

  /** The same budgets through a view whose every call fails once `signal` aborts. */
  until(signal: AbortSignal): BoundedFs {
    return new BoundedFs(this.fs, this.limits, {
      retained: this.retained,
      ledger: this.#ledger,
      parents: this.parents,
      signal: this.#signal === null ? signal : AbortSignal.any([this.#signal, signal]),
    });
  }

  get operations(): number {
    return this.#ledger.operations;
  }

  get readBudget(): number {
    return Math.min(this.limits.readBudget, this.retained.max);
  }

  get maxRetainedBytes(): number {
    return this.retained.max;
  }

  #charge(effect: "read" | "write" = "read"): void {
    if (this.#signal?.aborted === true) throw new CommandStoppedError();
    if (effect === "write") this.parents.forget();
    this.#ledger.operations++;
    if (this.#ledger.operations > this.limits.maxOperations) {
      throw new ShellLimitError(
        "operations",
        `exceeded ${this.limits.maxOperations} filesystem operations`,
      );
    }
  }

  realpath(path: string): RealPath {
    this.#charge();
    return this.fs.realpath(path);
  }

  stat(path: string): Stat | null {
    if (path === DEV_NULL) return devNullStat();
    this.#charge();
    return absentAsNull(() => this.fs.stat(path));
  }

  statTarget(path: string): Stat | null {
    if (path === DEV_NULL) return devNullStat();
    this.#charge();
    return absentAsNull(() => this.fs.statTarget(path));
  }

  readFile(path: string): Uint8Array {
    if (path === DEV_NULL) return new Uint8Array();
    this.#charge();
    return this.fs.readFile(path);
  }

  readRange(path: string, offset: number, length: number): Uint8Array {
    if (path === DEV_NULL) return new Uint8Array();
    this.#charge();
    return this.fs.readRange(path, offset, length);
  }

  readdir(path: string): Dirent[] {
    this.#charge();
    return this.fs.readdir(path);
  }

  scan(root: string, options: ScanOptions): ScanEntry[] {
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
    if (!paths.includes(DEV_NULL)) {
      this.#charge();
      return this.fs.readFiles(paths, options);
    }
    const others = paths.filter((path) => path !== DEV_NULL);
    const batch: ReadBatch =
      others.length === 0 ? { files: new Map(), remaining: [] } : this.readFiles(others, options);
    batch.files.set(DEV_NULL, new Uint8Array());
    // `remaining` is the end of the caller's own list, so what was taken out belongs in it.
    let from = paths.length;
    for (let left = batch.remaining.length; left > 0; ) if (paths[--from] !== DEV_NULL) left--;
    return { files: batch.files, remaining: paths.slice(from) };
  }

  glob(root: string, pattern: string, options?: { limit?: number }): string[] {
    this.#charge();
    return this.fs.glob(root, pattern, options);
  }

  globPage(root: string, pattern: string, options?: GlobOptions): GlobPage {
    this.#charge();
    return this.fs.globPage(root, pattern, options);
  }

  listEntries(root: string, options?: ListOptions): ListPage {
    this.#charge();
    return this.fs.listEntries(root, options);
  }

  writeFiles(entries: readonly WriteEntry[], options?: WriteOptions): void {
    this.#charge("write");
    this.fs.writeFiles(entries, options);
  }

  copyFiles(entries: readonly CopyEntry[], options?: CopyOptions): CopyBatch {
    // Copying /dev/null reads it: the destination becomes an empty file.
    const fromNull = entries.filter((entry) => entry.source === DEV_NULL);
    if (fromNull.length === 0) {
      this.#charge("write");
      return this.fs.copyFiles(entries, options);
    }
    this.writeFiles(
      fromNull.map((entry) => ({ path: entry.destination, bytes: new Uint8Array() })),
    );
    return {
      copied: fromNull.length,
      remaining: entries.filter((entry) => entry.source !== DEV_NULL),
    };
  }

  touchFiles(paths: readonly string[], options?: TouchOptions): void {
    this.#charge("write");
    this.fs.touchFiles(paths, options);
  }

  writeFileStream(path: string, chunks: Iterable<Uint8Array>, options?: StreamWriteOptions): void {
    this.#charge("write");
    this.fs.writeFileStream(path, chunks, options);
  }

  makeDirectories(paths: readonly string[]): void {
    this.#charge("write");
    this.fs.makeDirectories(paths);
  }

  removeFiles(paths: readonly string[], options?: RemoveOptions): void {
    this.#charge("write");
    this.fs.removeFiles(paths, options);
  }

  /**
   * Remove what a failing command staged. Uncharged, so a command that ran
   * out of operations can still leave nothing hidden behind.
   */
  discardStaged(paths: readonly string[]): void {
    this.fs.removeFiles(paths, { recursive: true, force: true });
  }

  rename(oldPath: string, newPath: string): void {
    const name = newName(this, newPath);
    this.#charge("write");
    this.fs.rename(oldPath, name);
  }

  readlink(path: string): string {
    this.#charge();
    return this.fs.readlink(path);
  }

  symlink(target: string, path: string): void {
    const name = newName(this, path);
    this.#charge("write");
    this.fs.symlink(target, name);
  }

  link(existingPath: string, newPath: string): void {
    const name = newName(this, newPath);
    this.#charge("write");
    this.fs.link(existingPath, name);
  }

  chmod(path: string, mode: number): void {
    this.#charge("write");
    this.fs.chmod(path, mode);
  }

  rmdir(path: string): void {
    this.#charge("write");
    this.fs.rmdir(path);
  }
}

export interface CommandContext {
  readonly fs: BoundedFs;
  /** Fires when whoever invoked this command stopped waiting for it. */
  readonly signal?: AbortSignal;
  /** Absolute, already resolved against the session. */
  readonly cwd: string;
  /** Arguments after the command name, globs already expanded. */
  readonly argv: readonly string[];
  /** The previous stage, or null when this command is first. */
  readonly stdin: ByteStream | null;
  /**
   * The exported variables, frozen: the caller's snapshot as the script has
   * exported, changed, or unset it, plus this command's prefix assignments.
   */
  readonly env?: Readonly<Record<string, string>>;
  /** Status of the most recently selected pipeline in the current list. */
  readonly currentStatus: number;
  /** True only for a direct command that may terminate this run. */
  readonly mayExitRun: boolean;
  /** The command's one-based source line, which Bash's builtins name in diagnostics. */
  readonly line: number;
  /** `bash: line N`, or `environment: line N` inside a function: Bash's diagnostic prefix. */
  readonly location: string;
  /** Milliseconds since the epoch, from `ShellOptions.now`. The shell's only clock. */
  now(): number;
  /** What the run may still spend in `sleep`, shared by every command of the run. */
  readonly waits: WaitLedger;
  /** Whether the shell defines a function of this name now; `type` and `command -v` ask. */
  definesFunction(name: string): boolean;
  /** From a lifted `head -N`. Sizes the first discovery page. */
  readonly limitHint: number | null;
  /** Planned stream destinations and the bytes still available to this stage. */
  readonly output: CommandOutput;
  /** Write exact diagnostic bytes without a command prefix or newline. */
  diagnostic(bytes: Uint8Array): void;
  /** Write a diagnostic. Already honours `2>/dev/null` and `2>&1`. */
  warn(message: string): void;
  /** Change the session's working directory, recording `OLDPWD`. Only `cd` uses it. */
  chdir(path: string): void;
  /** `$OLDPWD`, for `cd -`. */
  readonly oldpwd: string | undefined;
  /** Stdout's `>> file` and stdin's `< file` inode, so `cat` can refuse to append a file to itself. */
  readonly redirected: { readonly appendPath: string | null; readonly stdinIno: number | null };
  /**
   * Run another registered command. `xargs`, `find -exec`, and `env` use it; it exists as
   * a named seam rather than a registry handed to every command so that the
   * set of commands able to invoke others stays one grep away.
   *
   * The sub-invocation shares this context's `fs`, so its filesystem calls
   * count against the same ceiling — a `xargs` over ten thousand paths
   * cannot escape the budget by spreading the work across invocations.
   *
   * Returns null when no such command is registered.
   */
  invoke(
    name: string,
    argv: readonly string[],
    options?: InvokeOptions,
  ): Promise<CommandResult | null>;
}

export interface InvokeOptions {
  /** Replaces the environment the sub-invocation sees, as `env NAME=value cmd` does. */
  readonly env?: Readonly<Record<string, string>>;
  /** What the sub-invocation reads; none by default, as `xargs` gives its commands. */
  readonly stdin?: ByteStream | null;
  /** Stops the sub-invocation: its filesystem calls fail and a `sleep` ends. */
  readonly signal?: AbortSignal;
}

export interface CommandOutput {
  readonly maxStdoutBytes: number;
  readonly maxStderrBytes: number;
  readonly maxCombinedOutputBytes: number;
  readonly discardStderr: boolean;
}

export interface CommandResult {
  readonly stdout: ByteStream;
  /** Valid once stdout is drained or closed. */
  status(): number;
  /** Valid once stdout is drained or closed. */
  truncated?(): boolean;
  /** Shell-level control requested after this command has settled. */
  readonly control?: { readonly kind: "exit"; readonly terminateRun: boolean };
}

export type Command = (context: CommandContext) => CommandResult | Promise<CommandResult>;

/** A command that produces its whole output at once. */
export function result(stdout: ByteStream, status = 0): CommandResult {
  return { stdout, status: () => status, truncated: () => false };
}

/**
 * A command whose exit status is only known after its stream is consumed —
 * `grep` returns 1 when nothing matched, and that is not known up front.
 */
export function deferred(build: (setStatus: (code: number) => void) => ByteStream): CommandResult {
  let status = 0;
  const stdout = build((code) => {
    status = code;
  });
  return { stdout, status: () => status, truncated: () => false };
}

/** A failed command: a diagnostic on stderr and a non-zero status. */
export function fail(context: CommandContext, message: string, status = 1): CommandResult {
  context.warn(message);
  return { stdout: (function* () {})(), status: () => status, truncated: () => false };
}
