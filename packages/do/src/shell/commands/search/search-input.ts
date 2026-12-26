// How rg turns stored or piped bytes into searchable text: it decodes by the
// byte order mark, and it notices a NUL only once it has read that far. Lines
// matched in an earlier read are already printed by then, so the output
// depends on where the reads end, and this follows ripgrep's.
//
// A chunk is never held back to fill a read: a pipe hands over what it has,
// and waiting for more would run the stage before this one further than asked.

import { type ByteStream, concat, encode, firstNul, NEWLINE } from "../../exec/bytes.js";
import type { BinaryPolicy } from "./search-output.js";
import { withoutBom } from "./search-text.js";

/** rg looks for a byte order mark in a read of its own. */
const MARK_BYTES = 3;
/** The first read of standard input, and every later read of UTF-16. */
const SMALL_READ = 8 * 1024;
/** Later reads fill the line buffer, which still holds the unfinished line. */
const LARGE_READ = 64 * 1024;

const MARKS = [
  [0xef, 0xbb, 0xbf],
  [0xff, 0xfe],
  [0xfe, 0xff],
];

export function utf16Encoding(bytes: Uint8Array): "utf-16le" | "utf-16be" | null {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  return null;
}

/** The same bytes, with the first chunk long enough to tell a byte order mark. */
async function* withWholeMark(stream: ByteStream): ByteStream {
  let head: Uint8Array | null = new Uint8Array(0);
  for await (const chunk of stream) {
    if (head === null) {
      yield chunk;
      continue;
    }
    const start: Uint8Array = head.length === 0 ? chunk : concat([head, chunk]);
    const undecided = MARKS.some(
      (mark) => start.length < mark.length && start.every((byte, index) => mark[index] === byte),
    );
    head = undecided ? start.slice() : null;
    if (!undecided) yield start;
  }
  if (head !== null && head.length > 0) yield head;
}

interface Piece {
  readonly bytes: Uint8Array;
  /** Where the reads of this piece end; past the last one they are large. */
  readonly readEnds: readonly number[];
}

/** The input as UTF-8 without its byte order mark. */
async function* decodedPieces(stream: ByteStream, reads: FirstReads): AsyncGenerator<Piece> {
  let decoder: InstanceType<typeof TextDecoder> | null = null;
  let first = true;
  for await (const chunk of withWholeMark(stream)) {
    let start = 0;
    let end = reads.plain;
    if (first) {
      first = false;
      const encoding = utf16Encoding(chunk);
      if (encoding === null) {
        const bytes = withoutBom(chunk);
        const marked = chunk.length - bytes.length;
        yield { bytes, readEnds: marked > 0 ? [reads.marked] : [MARK_BYTES, end] };
        continue;
      }
      decoder = new TextDecoder(encoding, { ignoreBOM: true });
      start = 2;
      end = reads.utf16;
    }
    if (decoder === null) {
      yield { bytes: chunk, readEnds: [] };
      continue;
    }
    for (; start < chunk.length; start = end, end += SMALL_READ) {
      const text = encode(decoder.decode(chunk.subarray(start, end), { stream: true }));
      // rg looks for a UTF-8 mark again in what it decoded.
      const bytes = start === 2 ? withoutBom(text) : text;
      yield { bytes, readEnds: [bytes.length] };
    }
  }
  if (decoder !== null) {
    const bytes = encode(decoder.decode());
    yield { bytes, readEnds: [bytes.length] };
  }
}

/** The start and end of the read that takes in the byte at `offset`. */
function readAround({ bytes, readEnds }: Piece, offset: number): [number, number] {
  let start = 0;
  for (const end of readEnds) {
    if (offset < end) return [start, end];
    start = end;
  }
  for (;;) {
    const unfinished = start - (bytes.lastIndexOf(NEWLINE, start - 1) + 1);
    const end = start + (unfinished < LARGE_READ ? LARGE_READ - unfinished : LARGE_READ);
    if (offset < end) return [start, end];
    start = end;
  }
}

/** How much of a text searched as one rg checks for a NUL before it looks for matches. */
export const WHOLE_TEXT_PROBE = LARGE_READ;

/** Where the first read behind the mark's own ends, which decides what a NUL still lets through. */
export interface FirstReads {
  readonly plain: number;
  readonly utf16: number;
  /** For text behind a UTF-8 mark, counted without the mark. */
  readonly marked: number;
}

const STDIN_READS: FirstReads = {
  plain: SMALL_READ,
  utf16: SMALL_READ,
  marked: SMALL_READ - MARK_BYTES,
};
/** A file by its path: plain text goes straight to the line buffer. */
export const FILE_READS: FirstReads = {
  plain: LARGE_READ,
  utf16: MARK_BYTES + SMALL_READ,
  marked: LARGE_READ,
};

/** Whether rg meets a NUL in the first read of a file, before it has searched a line. */
export function hasNulAtOnce(stored: Uint8Array): boolean {
  return firstNul(withoutBom(stored).subarray(0, LARGE_READ)) >= 0;
}

export class DecodedInput {
  readonly #stream: ByteStream;
  readonly #reads: FirstReads;
  #nulOffset: number | null = null;

  constructor(stream: ByteStream, reads = STDIN_READS) {
    this.#stream = stream;
    this.#reads = reads;
  }

  /** Where the first NUL read so far stands in the decoded text. */
  get nulOffset(): number | null {
    return this.#nulOffset;
  }

  /** The decoded text as it stands, for a search that looks for NUL bytes itself. */
  async *raw(): ByteStream {
    for await (const { bytes } of decodedPieces(this.#stream, this.#reads)) yield bytes;
  }

  /** `quit` ends the stream before the read with a NUL; `convert` makes each one a line end. */
  async *read(policy: BinaryPolicy): ByteStream {
    let offset = 0;
    for await (const piece of decodedPieces(this.#stream, this.#reads)) {
      const { bytes } = piece;
      const nul = firstNul(bytes);
      if (nul < 0) {
        yield bytes;
        offset += bytes.length;
        continue;
      }
      if (this.#nulOffset === null) {
        const [start] = readAround(piece, nul);
        if (start > 0) yield bytes.subarray(0, start);
        this.#nulOffset = offset + nul;
        if (policy === "quit") return;
        yield* withoutNul(bytes.subarray(start));
      } else {
        yield* withoutNul(bytes);
      }
      offset += bytes.length;
    }
  }
}

/** Copies only the blocks that hold a NUL, one at a time; the rest is handed on as it is. */
function* withoutNul(bytes: Uint8Array): Generator<Uint8Array> {
  let kept = 0;
  for (let start = 0; start < bytes.length; start += LARGE_READ) {
    const block = bytes.subarray(start, start + LARGE_READ);
    if (firstNul(block) < 0) continue;
    if (start > kept) yield bytes.subarray(kept, start);
    yield block.map((byte) => (byte === 0 ? NEWLINE : byte));
    kept = start + block.length;
  }
  if (kept < bytes.length) yield bytes.subarray(kept);
}
