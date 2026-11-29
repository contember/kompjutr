// Numeric printf operands as Bash reads them: `strtoimax`/`strtold` with base
// detection, a leading `'` or `"` for a character code, and a diagnostic plus
// the parsed prefix when text follows the number.

import { encode } from "../../exec/bytes.js";

const MAX = (1n << 63n) - 1n;
const MIN = -(1n << 63n);

export interface Parsed<T> {
  readonly value: T;
  /** Fails the command with status 1 after printing the value. */
  readonly error: string | null;
  /** Printed, but the status stays 0 (Bash's out-of-range warning). */
  readonly warning: string | null;
}

/** The first byte's value of `'c` or `"c`, as the C locale reads it. */
function characterCode(text: string): number | null {
  if (!text.startsWith("'") && !text.startsWith('"')) return null;
  return encode(text.slice(1))[0] ?? 0;
}

export function parseInteger(text: string): Parsed<bigint> {
  if (text === "") return { value: 0n, error: null, warning: null };
  const code = characterCode(text);
  if (code !== null) return { value: BigInt(code), error: null, warning: null };
  const match = /^[ \t\n]*([+-]?)(0[xX][0-9A-Fa-f]+|0[0-7]*|[1-9][0-9]*)/.exec(text);
  if (match === null) return { value: 0n, error: `${text}: invalid number`, warning: null };
  const [prefix = "", sign = "", body = ""] = match;
  const octal = body.length > 1 && /^0[0-7]/.test(body);
  let value = BigInt(octal ? `0o${body.slice(1)}` : body);
  if (sign === "-") value = -value;
  const error = text.length === prefix.length ? null : invalidNumber(text);
  if (value > MAX || value < MIN) {
    return {
      value: value > MAX ? MAX : MIN,
      error,
      warning: `warning: ${text}: Numerical result out of range`,
    };
  }
  return { value, error, warning: null };
}

/** Bash's `sh_invalidnum` wording, chosen from the operand's spelling. */
function invalidNumber(text: string): string {
  if (/^0[xX]/.test(text)) return `${text}: invalid hex number`;
  if (/^0[0-9]/.test(text)) return `${text}: invalid octal number`;
  return `${text}: invalid number`;
}

const FLOAT =
  /^[ \t\n]*([+-]?)(inf(?:inity)?|nan|0[xX](?:[0-9A-Fa-f]+\.?[0-9A-Fa-f]*|\.[0-9A-Fa-f]+)(?:[pP][+-]?[0-9]+)?|(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)/i;

export function parseReal(text: string): Parsed<number> {
  if (text === "") return { value: 0, error: null, warning: null };
  const code = characterCode(text);
  if (code !== null) return { value: code, error: null, warning: null };
  const match = FLOAT.exec(text);
  if (match === null) return { value: 0, error: `${text}: invalid number`, warning: null };
  const [prefix = "", sign = "", body = ""] = match;
  const magnitude = floatValue(body.toLowerCase());
  const value = sign === "-" ? -magnitude : magnitude;
  const rest = text.slice(prefix.length);
  return { value, error: rest === "" ? null : `${text}: invalid number`, warning: null };
}

function floatValue(body: string): number {
  if (body.startsWith("inf")) return Number.POSITIVE_INFINITY;
  if (body === "nan") return Number.NaN;
  if (!body.startsWith("0x")) return Number(body);
  const [mantissa = "", exponent = "0"] = body.slice(2).split("p");
  const [whole = "", fraction = ""] = mantissa.split(".");
  const digits = `${whole}${fraction}`;
  const scaled = digits === "" ? 0 : Number.parseInt(digits, 16);
  return scaled * 2 ** (Number(exponent) - 4 * fraction.length);
}

/** Two's complement of a negative value, as `%u`, `%o`, and `%x` print it. */
export function unsigned(value: bigint): bigint {
  return value < 0n ? value + (1n << 64n) : value;
}
