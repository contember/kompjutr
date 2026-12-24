// The ceilings one run works under, and what is left of them.

export const DEFAULT_RETAINED_BYTES = 16 * 1024 * 1024;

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

// `sleep` waits for real, and one shell run is one Durable Object request, so
// every `sleep` of a run draws on one allowance; a per-call cap would let a
// loop wait ten thousand times as long (ADR-0027).

/** The longest total wait one run may spend sleeping, in seconds. */
export const MAX_SLEEP_SECONDS = 60;

export class WaitLedger {
  #remainingMs = MAX_SLEEP_SECONDS * 1000;

  get remainingSeconds(): number {
    return this.#remainingMs / 1000;
  }

  /** Records time actually waited, so a `sleep` stopped early pays only for what it slept. */
  spend(milliseconds: number): void {
    this.#remainingMs = Math.max(0, this.#remainingMs - milliseconds);
  }
}
