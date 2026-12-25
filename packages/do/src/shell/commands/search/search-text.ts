import type { RetainedBudget } from "../../exec/context.js";
import { sequenceWidth } from "../../exec/utf8.js";

const DECODER = new TextDecoder("utf-8", { ignoreBOM: true });
const STRICT_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const BINARY_STRING_CHUNK_BYTES = 8192;

export type JsonText = { text: string } | { bytes: string };

export function jsonText(bytes: Uint8Array): JsonText {
  try {
    return { text: STRICT_DECODER.decode(bytes) };
  } catch {
    let binary = "";
    for (let start = 0; start < bytes.length; start += BINARY_STRING_CHUNK_BYTES) {
      binary += String.fromCharCode(...bytes.subarray(start, start + BINARY_STRING_CHUNK_BYTES));
    }
    return { bytes: btoa(binary) };
  }
}

export function withoutBom(bytes: Uint8Array): Uint8Array {
  return bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? bytes.subarray(3) : bytes;
}

export interface SearchText {
  readonly text: string;
  byteOffset(index: number): number;
  release(): void;
}

export function searchText(bytes: Uint8Array, retained: RetainedBudget): SearchText {
  const releaseText = retained.retain(bytes.length * 4, "search decoded text");
  let releaseOffsets = () => {};
  try {
    const decoded = DECODER.decode(bytes);
    releaseOffsets = retained.retain((decoded.length + 1) * 4, "search byte offsets");
    const offsets = new Uint32Array(decoded.length + 1);
    let byte = 0;
    for (let index = 0; index < decoded.length; index++) {
      offsets[index] = byte;
      const point = decoded.codePointAt(index) ?? 0;
      if (point > 0xffff) {
        offsets[++index] = byte;
        byte += 4;
      } else if (point === 0xfffd) {
        byte += sequenceWidth(bytes, byte);
      } else {
        byte += point < 0x80 ? 1 : point < 0x800 ? 2 : 3;
      }
    }
    offsets[decoded.length] = byte;
    // Lone surrogates mark malformed bytes, so Unicode atoms cannot match a replacement character.
    const text = decoded.replace(/\ufffd/g, (value: string, index: number) => {
      const start = offsets[index] ?? 0;
      return bytes[start] === 0xef && bytes[start + 1] === 0xbf && bytes[start + 2] === 0xbd
        ? value
        : "\ud800";
    });
    return {
      text,
      byteOffset: (index) => offsets[index] ?? bytes.length,
      release: () => {
        releaseOffsets();
        releaseText();
      },
    };
  } catch (error) {
    releaseOffsets();
    releaseText();
    throw error;
  }
}
