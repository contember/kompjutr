import { decode, encode } from "./bytes.js";
import { ShellLimitError } from "./context.js";

export function addUtf8Bytes(current: number, value: string, label: string): number {
  const bytes = utf8Bytes(value);
  if (bytes > Number.MAX_SAFE_INTEGER - current) {
    throw new ShellLimitError("arguments", `${label} has an invalid retained size`);
  }
  return current + bytes;
}

/** Match TextEncoder's replacement of unpaired surrogates without allocating. */
export function utf8Bytes(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index++;
      } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

/** Consume the same maximal malformed prefix as the platform UTF-8 decoder. */
export function sequenceWidth(bytes: Uint8Array, offset: number): number {
  const lead = bytes[offset] ?? 0;
  const width =
    lead >= 0xc2 && lead <= 0xdf
      ? 2
      : lead >= 0xe0 && lead <= 0xef
        ? 3
        : lead >= 0xf0 && lead <= 0xf4
          ? 4
          : 1;
  for (let index = 1; index < width; index++) {
    const byte = bytes[offset + index];
    const minimum =
      index === 1 && lead === 0xe0 ? 0xa0 : index === 1 && lead === 0xf0 ? 0x90 : 0x80;
    const maximum =
      index === 1 && lead === 0xed ? 0x9f : index === 1 && lead === 0xf4 ? 0x8f : 0xbf;
    if (byte === undefined || byte < minimum || byte > maximum) return index;
  }
  return width;
}

/** What stands for the byte 0x00 in `bytesAsText`; only 0x80 to 0xff are ever malformed. */
const MALFORMED = 0xdc00;

/**
 * UTF-8 as text that `textAsBytes` turns back into the same bytes. A byte that is not
 * UTF-8 becomes a lone surrogate, one character to a pattern, not U+FFFD.
 */
export function bytesAsText(bytes: Uint8Array): string {
  const decoded = decode(bytes);
  let text = "";
  let copied = 0;
  let byte = 0;
  let index = 0;
  for (let at = decoded.indexOf("\ufffd"); at !== -1; at = decoded.indexOf("\ufffd", at + 1)) {
    byte += utf8Bytes(decoded.slice(index, at));
    index = at + 1;
    const width = sequenceWidth(bytes, byte);
    if (
      width !== 3 ||
      bytes[byte] !== 0xef ||
      bytes[byte + 1] !== 0xbf ||
      bytes[byte + 2] !== 0xbd
    ) {
      text += decoded.slice(copied, at);
      for (const each of bytes.subarray(byte, byte + width)) {
        text += String.fromCharCode(MALFORMED + each);
      }
      copied = index;
    }
    byte += width;
  }
  return copied === 0 ? decoded : text + decoded.slice(copied);
}

/** The bytes of a text from `bytesAsText`, edited or not. */
export function textAsBytes(text: string): Uint8Array {
  const malformed = /[\udc80-\udcff]/gu;
  if (!malformed.test(text)) return encode(text);
  const bytes = new Uint8Array(utf8Bytes(text));
  let length = 0;
  let copied = 0;
  const copy = (until: number): void => {
    const piece = encode(text.slice(copied, until));
    bytes.set(piece, length);
    length += piece.length;
  };
  malformed.lastIndex = 0;
  while (malformed.test(text)) {
    const index = malformed.lastIndex - 1;
    if (index > copied) copy(index);
    bytes[length++] = text.charCodeAt(index) - MALFORMED;
    copied = index + 1;
  }
  copy(text.length);
  return bytes.slice(0, length);
}
