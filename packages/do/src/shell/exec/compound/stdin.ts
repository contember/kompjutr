// A compound stage's stdin, shared by the commands of its body in order.
//
// `{ head -1; cat; } < f` hands both inner commands the same input: each
// pipeline borrows the cursor in turn. Over a file, a consumer that stops
// inside a chunk (`head`) returns the unused suffix for the next borrower, as
// `head` seeks back on a regular file. Over a pipe or a here-document there
// is nothing to seek, so a chunk once read is consumed: Bash agrees for
// `head -n`, which reads ahead, but not for `head -c`, which reads exactly
// N bytes (a divergence pinned in compound.test.ts).

import {
  type ByteStream,
  close,
  liveReader,
  restoreUnread,
  rewinds,
  withLiveReader,
  withUnusedRestorer,
} from "../bytes.js";
import type { CommandContext, RetainedBudget } from "../context.js";
import type { StdinCursor } from "./frame.js";

export class StreamCursor implements StdinCursor {
  #pending: { readonly bytes: Uint8Array; readonly release: () => void } | null = null;
  #exhausted = false;
  #closed = false;
  #returning = false;

  constructor(
    private readonly source: ByteStream,
    private readonly retained: RetainedBudget,
    private readonly seekable: boolean,
  ) {}

  borrow(): ByteStream {
    const lend = (live: boolean): ByteStream =>
      withUnusedRestorer(this.#read(live), (unused) => this.#restore(unused), this.seekable);
    return this.seekable ? withLiveReader(lend(false), () => lend(true)) : lend(false);
  }

  async *#read(live: boolean): AsyncGenerator<Uint8Array, void, undefined> {
    for (;;) {
      const chunk = await this.#take();
      if (chunk !== null) yield chunk;
      else if (live && !this.#exhausted && !this.#closed) yield new Uint8Array(0);
      else return;
    }
  }

  async #take(): Promise<Uint8Array | null> {
    const pending = this.#pending;
    if (pending !== null) {
      this.#pending = null;
      pending.release();
      return pending.bytes;
    }
    if (this.#exhausted || this.#closed) return null;
    const next = await this.source.next();
    if (next.done) {
      this.#exhausted = true;
      return null;
    }
    // A followed file yields an empty chunk at its current end: this reader's EOF only.
    if (this.seekable && next.value.length === 0) return null;
    return next.value;
  }

  #restore(unused: Uint8Array): void {
    if (this.#returning) {
      restoreUnread(this.source, unused);
      return;
    }
    this.#pending?.release();
    // The suffix outlives the chunk its producer reserved, so it holds its own reservation.
    this.#pending = {
      bytes: unused,
      release: this.retained.retain(unused.length, "compound stdin"),
    };
  }

  /**
   * Gives what was handed back and not read again to the input this one borrowed.
   * One stop signal reaches this cursor before those that borrow from it, so what
   * they hand back in the same turn passes through.
   */
  handBack(): void {
    this.#returning = true;
    queueMicrotask(() => {
      this.#returning = false;
    });
    const pending = this.#pending;
    if (pending === null) return;
    this.#pending = null;
    pending.release();
    restoreUnread(this.source, pending.bytes);
  }

  async close(): Promise<void> {
    this.#pending?.release();
    this.#pending = null;
    if (this.#closed) return;
    this.#closed = true;
    await close(this.source);
  }
}

/**
 * A command's own stdin, lent to the commands it runs one after another. What they
 * leave unread goes back to whoever lent it to this command.
 */
export class InheritedStdin extends StreamCursor {
  readonly #signal: AbortSignal | undefined;
  readonly #stopped = (): void => this.handBack();

  constructor(input: ByteStream, context: CommandContext) {
    const seekable = context.redirected.stdinIno !== null || rewinds(input);
    super(liveReader(input), context.fs.retained, seekable);
    this.#signal = context.signal;
  }

  /**
   * Call before the first command starts. Whoever stops this one goes on at once, so
   * the unread input has to be back by then.
   */
  open(): void {
    this.#signal?.addEventListener("abort", this.#stopped, { once: true });
  }

  override async close(): Promise<void> {
    this.#signal?.removeEventListener("abort", this.#stopped);
    if (this.#signal?.aborted !== true) this.handBack();
    await super.close();
  }
}

/**
 * The pipe into a later pipeline stage. A command substitution in the stage
 * reads it first, as a Bash stage's substitution inherits the stage's stdin;
 * the command gets the rest. Unread, the pipe passes through untouched.
 */
export class PipeInput implements StdinCursor {
  #cursor: StreamCursor | null = null;

  constructor(
    private readonly stream: ByteStream | null,
    private readonly retained: RetainedBudget,
  ) {}

  borrow(): ByteStream | null {
    if (this.stream === null) return null;
    this.#cursor ??= new StreamCursor(this.stream, this.retained, false);
    return this.#cursor.borrow();
  }

  /** What the stage's command reads. */
  take(): ByteStream | null {
    const cursor = this.#cursor;
    if (cursor === null) return this.stream;
    return (async function* (): AsyncGenerator<Uint8Array, void, undefined> {
      try {
        yield* cursor.borrow();
      } finally {
        await cursor.close();
      }
    })();
  }
}
