// How rg turns stored or piped bytes into searchable text: it decodes by the
// byte order mark, and it notices a NUL only once it has read that far. Lines
// matched in an earlier read are already printed by then, so the output
// depends on where the reads end, and this follows ripgrep's.

import { type ByteStream, encode, firstNul, NEWLINE } from "../../exec/bytes.js";
import type { BinaryPolicy } from "./search-output.js";
import { withoutBom } from "./search-text.js";

const READ_BYTES = 8 * 1024;
/** rg looks for a byte order mark in a read of its own. */
const MARK_BYTES = 3;

export function utf16Encoding(bytes: Uint8Array): "utf-16le" | "utf-16be" | null {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  return null;
}

/** The stream in fixed-size blocks, each a fresh buffer its reader may change. */
async function* blocks(stream: ByteStream): ByteStream {
  let block = new Uint8Array(READ_BYTES);
  let filled = 0;
  for await (const chunk of stream) {
    for (let at = 0; at < chunk.length; ) {
      const part = chunk.subarray(at, at + READ_BYTES - filled);
      block.set(part, filled);
      filled += part.length;
      at += part.length;
      if (filled < READ_BYTES) continue;
      yield block;
      block = new Uint8Array(READ_BYTES);
      filled = 0;
    }
  }
  if (filled > 0) yield block.subarray(0, filled);
}

/** The input as UTF-8 without its byte order mark, in ripgrep's reads. */
export async function* decodedReads(stream: ByteStream): ByteStream {
  let decoder: InstanceType<typeof TextDecoder> | null = null;
  let first = true;
  for await (const block of blocks(stream)) {
    if (first) {
      first = false;
      const encoding = utf16Encoding(block);
      if (encoding !== null) {
        decoder = new TextDecoder(encoding, { ignoreBOM: true });
        // rg looks for a UTF-8 mark again in what it decoded.
        yield withoutBom(encode(decoder.decode(block.subarray(2), { stream: true })));
        continue;
      }
      const text = withoutBom(block);
      if (text.length === block.length) yield text.subarray(0, MARK_BYTES);
      yield text.length === block.length ? text.subarray(MARK_BYTES) : text;
      continue;
    }
    yield decoder === null ? block : encode(decoder.decode(block, { stream: true }));
  }
  if (decoder !== null) yield encode(decoder.decode());
}

export class DecodedInput {
  readonly #stream: ByteStream;
  readonly #policy: BinaryPolicy;
  #nulOffset: number | null = null;

  constructor(stream: ByteStream, policy: BinaryPolicy) {
    this.#stream = stream;
    this.#policy = policy;
  }

  /** Where the first NUL read so far stands in the decoded text. */
  get nulOffset(): number | null {
    return this.#nulOffset;
  }

  /** `quit` ends the stream at a NUL; `convert` makes each one a line end. */
  async *read(): ByteStream {
    let offset = 0;
    for await (const read of decodedReads(this.#stream)) {
      const nul = firstNul(read);
      if (nul >= 0) {
        this.#nulOffset ??= offset + nul;
        if (this.#policy === "quit") return;
        for (let index = nul; index < read.length; index++) {
          if (read[index] === 0) read[index] = NEWLINE;
        }
      }
      offset += read.length;
      yield read;
    }
  }
}
