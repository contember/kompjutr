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

/** `scriptBytes` of a pattern, with GNU's character escapes read as the bytes they name. */
export function patternBytes(pattern: string): string {
  return convertEscapes(pattern, (byte) =>
    byte < 0x80 ? `\\x${byte.toString(16).padStart(2, "0")}` : String.fromCharCode(byteCode(byte)),
  );
}

/** The same for a replacement, where an escaped `&` or `\` is the character itself. */
export function replacementBytes(replacement: string): string {
  return convertEscapes(replacement, (byte) => {
    const char = String.fromCharCode(byteCode(byte));
    return char === "&" || char === "\\" ? `\\${char}` : char;
  });
}

const ESCAPE =
  /\\(?:x([0-9a-fA-F]{1,2})|d([0-9]{1,3})|o([0-7]{1,3})|c(\\\\|[^\\])|([afrv])|[\s\S])/g;
const CONTROLS = new Map([
  ["a", 0x07],
  ["f", 0x0c],
  ["r", 0x0d],
  ["v", 0x0b],
]);

function convertEscapes(script: string, write: (byte: number) => string): string {
  return scriptBytes(script).replace(
    ESCAPE,
    (written: string, hex?: string, decimal?: string, octal?: string, key?: string, name = "") => {
      let byte = CONTROLS.get(name);
      if (hex !== undefined) byte = Number.parseInt(hex, 16);
      else if (decimal !== undefined) byte = Number.parseInt(decimal, 10);
      else if (octal !== undefined) byte = Number.parseInt(octal, 8);
      else if (key !== undefined) byte = key.toUpperCase().charCodeAt(0) ^ 0x40;
      return byte === undefined ? written : write(byte & 0xff);
    },
  );
}

function byteCode(byte: number): number {
  return byte < 0x80 ? byte : HIGH_BYTES + byte;
}
