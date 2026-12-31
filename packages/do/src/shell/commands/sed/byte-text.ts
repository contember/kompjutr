// A line that is not valid UTF-8, as text of one character per byte, the way
// GNU sed reads it in the C locale. A byte above 0x7f takes a private-use
// character, not U+0080–U+00FF: `\w`, `\s`, and ignoring case see letters and
// a space there, and the C locale has neither.

import { decode, encode, equals } from "../../exec/bytes.js";

const HIGH_BYTES = 0xe000;
const CHUNK = 8192;

/** The text of a line, or null when its bytes would not survive as text. */
export function decodeExact(bytes: Uint8Array): string | null {
  const text = decode(bytes);
  // A line may hold a real U+FFFD, so the mark alone proves nothing.
  return text.includes("\ufffd") && !equals(encode(text), bytes) ? null : text;
}

export function bytesToText(bytes: Uint8Array): string {
  let text = "";
  for (let start = 0; start < bytes.length; start += CHUNK) {
    const codes = Array.from(bytes.subarray(start, start + CHUNK), byteCode);
    text += String.fromCharCode(...codes);
  }
  return text;
}

export function textToBytes(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index++) bytes[index] = text.charCodeAt(index) & 0xff;
  return bytes;
}

/** Script text as it meets such a line: the characters of its UTF-8 bytes. */
export function scriptBytes(script: string): string {
  return bytesToText(encode(script));
}

/** `scriptBytes` of a pattern, where `\xHH` above 0x7f also names a byte. */
export function patternBytes(pattern: string): string {
  return scriptBytes(pattern).replace(
    /\\(?:x([89a-fA-F][0-9a-fA-F])|[\s\S])/g,
    (written: string, hex: string | undefined) =>
      hex === undefined ? written : String.fromCharCode(byteCode(Number.parseInt(hex, 16))),
  );
}

function byteCode(byte: number): number {
  return byte < 0x80 ? byte : HIGH_BYTES + byte;
}
