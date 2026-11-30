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
