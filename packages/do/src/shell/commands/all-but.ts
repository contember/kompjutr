// `head -n -N` and `head -c -N`: everything except the last N lines or bytes.
// The tail that might still be dropped is held against the retained budget,
// so a long input streams through and only N lines or bytes are ever held.

import { type ByteStream, lines, NEWLINE } from "../exec/bytes.js";
import type { RetainedBudget } from "../exec/context.js";

export async function* allButLastLines(
  source: ByteStream,
  dropped: number,
  retained: RetainedBudget,
): ByteStream {
  if (dropped === 0) {
    yield* source;
    return;
  }
  const held: Array<{ readonly bytes: Uint8Array; release(): void }> = [];
  try {
    for await (const text of lines(source, retained)) {
      const release = retained.retain(text.length + 1, "head held lines");
      const bytes = new Uint8Array(text.length + 1);
      bytes.set(text);
      bytes[text.length] = NEWLINE;
      held.push({ bytes, release });
      // A line with a successor had a newline, so the one written always does.
      if (held.length > dropped) {
        const oldest = held.shift();
        if (oldest === undefined) continue;
        try {
          yield oldest.bytes;
        } finally {
          oldest.release();
        }
      }
    }
  } finally {
    for (const line of held) line.release();
  }
}

export async function* allButLastBytes(
  source: ByteStream,
  dropped: number,
  retained: RetainedBudget,
): ByteStream {
  if (dropped === 0) {
    yield* source;
    return;
  }
  const release = retained.retain(dropped, "head held bytes");
  try {
    let held = new Uint8Array(0);
    for await (const chunk of source) {
      const joined = new Uint8Array(held.length + chunk.length);
      joined.set(held);
      joined.set(chunk, held.length);
      const cut = joined.length - dropped;
      if (cut > 0) yield joined.slice(0, cut);
      held = cut > 0 ? joined.slice(cut) : joined;
    }
  } finally {
    release();
  }
}
