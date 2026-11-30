// Reading one `read` record from stdin. The kept bytes are copied into fixed
// blocks and decoded once at the end, so the record holds its own size, plus
// one flag byte per kept byte once an escape protects a delimiter; that is
// what the retained budget covers (ADR-0027). NUL bytes and escapes add no
// per-byte objects.

import { type ByteStream, restoreUnused } from "../bytes.js";
import type { CommandContext } from "../context.js";

const BLOCK_BYTES = 64 * 1024;
const BACKSLASH = 0x5c;
const NEWLINE = 0x0a;

export interface RecordOptions {
  readonly raw: boolean;
  readonly delimiter: number;
  /** `-n` or `-N`: stop after this many characters; null to read to the delimiter. */
  readonly count: number | null;
  /** `-N`: the delimiter is an ordinary byte. */
  readonly ordinaryDelimiter: boolean;
  /** Bytes whose escaped form must not split the record: the ASCII bytes of IFS. */
  readonly protect: ReadonlySet<number>;
}

/** The record with its backslashes removed, and which characters they protected. */
export interface ReadRecord {
  readonly text: string;
  /** Per character of `text`, 1 where an escape protected it; null when none did. */
  readonly escaped: Uint8Array | null;
  /** False when input ended before the delimiter or count. */
  readonly complete: boolean;
}

/** Kept bytes in fixed blocks, with flags for protected bytes in the blocks that have one. */
class RecordBytes {
  readonly blocks: Uint8Array[] = [];
  readonly flags: Array<Uint8Array | undefined> = [];
  length = 0;
  flagged = false;
  ascii = true;

  push(byte: number, protect: boolean): void {
    const offset = this.length % BLOCK_BYTES;
    if (offset === 0) this.blocks.push(new Uint8Array(BLOCK_BYTES));
    const index = this.blocks.length - 1;
    const block = this.blocks[index];
    if (block === undefined) return;
    block[offset] = byte;
    if (byte >= 0x80) this.ascii = false;
    if (protect) {
      let flags = this.flags[index];
      if (flags === undefined) {
        flags = new Uint8Array(BLOCK_BYTES);
        this.flags[index] = flags;
      }
      flags[offset] = 1;
      this.flagged = true;
    }
    this.length++;
  }

  /** Bytes the record holds now, with its flags: what the retained budget covers. */
  held(): number {
    return this.flagged ? 2 * this.length : this.length;
  }

  *slices(from = 0, to = this.length): Generator<Uint8Array> {
    for (let start = from; start < to; ) {
      const index = Math.floor(start / BLOCK_BYTES);
      const block = this.blocks[index];
      if (block === undefined) return;
      const end = Math.min(to, (index + 1) * BLOCK_BYTES);
      yield block.subarray(start - index * BLOCK_BYTES, end - index * BLOCK_BYTES);
      start = end;
    }
  }

  text(): string {
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
    const pieces: string[] = [];
    for (const slice of this.slices()) pieces.push(decoder.decode(slice, { stream: true }));
    pieces.push(decoder.decode());
    return pieces.join("");
  }

  /** The flags moved from byte offsets to character offsets of `text`. */
  escaped(text: string): Uint8Array | null {
    if (!this.flagged) return null;
    const mask = new Uint8Array(text.length);
    // Without multi-byte input a byte offset is a character offset.
    // A flush must not make the next decode strip a U+FEFF that `text()` keeps.
    const decoder = this.ascii ? null : new TextDecoder("utf-8", { ignoreBOM: true });
    let previous = 0;
    let at = 0;
    for (const [index, flags] of this.flags.entries()) {
      if (flags === undefined) continue;
      for (let offset = 0; offset < BLOCK_BYTES; offset++) {
        if (flags[offset] !== 1) continue;
        const byte = index * BLOCK_BYTES + offset;
        if (decoder === null) {
          mask[byte] = 1;
          continue;
        }
        for (const slice of this.slices(previous, byte)) {
          at += decoder.decode(slice, { stream: true }).length;
        }
        // A protected byte is ASCII, which ends any pending sequence as the
        // whole-record decode ends it.
        at += decoder.decode().length;
        mask[at] = 1;
        at++;
        previous = byte + 1;
      }
    }
    return mask;
  }
}

export async function readRecord(
  context: CommandContext,
  options: RecordOptions,
  utf8: boolean,
): Promise<ReadRecord> {
  const { count } = options;
  const bytes = new RecordBytes();
  let characters = 0;
  // Continuation bytes the current UTF-8 character still needs.
  let continuations = 0;
  let escapeNext = false;
  let reserved = 0;
  const releases: Array<() => void> = [];
  // Only the growth is reserved, so the record never counts twice.
  const reserve = (): void => {
    const held = bytes.held();
    if (held <= reserved) return;
    releases.push(context.fs.retained.retain(held - reserved, "read record"));
    reserved = held;
  };
  const input: ByteStream | null = context.stdin;
  /** Counts the byte; true once it completed the counted characters. */
  const counted = (byte: number): boolean => {
    if (utf8 && (byte & 0xc0) === 0x80) {
      continuations = Math.max(0, continuations - 1);
    } else {
      characters++;
      continuations = !utf8 ? 0 : byte >= 0xf0 ? 3 : byte >= 0xe0 ? 2 : byte >= 0xc0 ? 1 : 0;
    }
    return count !== null && characters >= count && continuations === 0;
  };
  const finish = (complete: boolean): ReadRecord => {
    reserve();
    const text = bytes.text();
    return { text, escaped: bytes.escaped(text), complete };
  };
  try {
    if (count === 0 || input === null) return { text: "", escaped: null, complete: count === 0 };
    for (;;) {
      const step = await input.next();
      if (step.done === true) break;
      const chunk = step.value;
      for (let index = 0; index < chunk.length; index++) {
        const byte = chunk[index] ?? 0;
        if (count !== null && characters >= count && (!utf8 || (byte & 0xc0) !== 0x80)) {
          // An incomplete character at the count ends where the next one starts.
          restoreUnused(input, chunk.subarray(index));
          return finish(true);
        }
        if (escapeNext) {
          escapeNext = false;
          // A backslash-newline joins the next line to the record.
          if (byte === NEWLINE) continue;
          bytes.push(byte, options.protect.has(byte));
        } else if (!options.raw && byte === BACKSLASH) {
          escapeNext = true;
          continue;
        } else if (!options.ordinaryDelimiter && byte === options.delimiter) {
          restoreUnused(input, chunk.subarray(index + 1));
          return finish(true);
        } else if (byte === 0) {
          // Bash drops NUL bytes, which a shell variable cannot hold.
          continue;
        } else {
          bytes.push(byte, false);
        }
        if (counted(byte)) {
          restoreUnused(input, chunk.subarray(index + 1));
          return finish(true);
        }
      }
      reserve();
    }
    // Input that ends inside the counted character still completes the count.
    return finish(count !== null && characters >= count);
  } finally {
    for (const release of releases) release();
  }
}
