// Bash's `printf` builtin under the C locale: escapes, flags, width and
// precision (literal or `*`), and the d i o u x X f F e E g G c s b
// conversions. Output is bytes: `%s` widths count bytes, and `\NNN` writes the
// byte itself. Numbers round as glibc does (`../cformat.ts`). The format is
// reused while operands remain; a field is reserved against the retained
// budget before it is built.

import { type ByteStream, encode } from "../../exec/bytes.js";
import type { Command, CommandContext } from "../../exec/context.js";
import { type ConversionFlags, formatFloat, formatInteger, pad } from "../cformat.js";
import { UsageError } from "../flags.js";
import { type FormatToken, parseFormat, readEscape } from "./format.js";
import { parseInteger, parseReal, unsigned } from "./numbers.js";

export const printf: Command = (context) => {
  const argv = context.argv[0] === "--" ? context.argv.slice(1) : context.argv;
  const format = argv[0];
  if (format === undefined) throw new UsageError("usage: printf FORMAT [ARGUMENT]...");
  if (format === "-v") throw new UsageError("-v is not supported");
  const tokens = parseFormat(format);
  let status = 0;
  const stdout = render(context, tokens, argv.slice(1), () => {
    status = 1;
  });
  return { stdout, status: () => status, truncated: () => false };
};

class Operands {
  #index = 0;
  constructor(private readonly values: readonly string[]) {}

  get remaining(): boolean {
    return this.#index < this.values.length;
  }

  next(): string | undefined {
    const value = this.values[this.#index];
    if (value !== undefined) this.#index++;
    return value;
  }
}

function* render(
  context: CommandContext,
  tokens: readonly FormatToken[],
  values: readonly string[],
  fail: () => void,
): ByteStream {
  const operands = new Operands(values);
  const consumes = tokens.some((token) => token.kind === "conversion");
  const integer = (text: string | undefined): bigint => {
    const parsed = parseInteger(text ?? "");
    if (parsed.warning !== null) context.warn(parsed.warning);
    if (parsed.error !== null) {
      context.warn(parsed.error);
      fail();
    }
    return parsed.value;
  };
  const float = (text: string | undefined): number => {
    const parsed = parseReal(text ?? "");
    if (parsed.error !== null) {
      context.warn(parsed.error);
      fail();
    }
    return parsed.value;
  };

  do {
    for (const token of tokens) {
      if (token.kind === "bytes") {
        yield token.bytes;
        continue;
      }
      if (token.kind === "badEscape") {
        context.warn("missing hex digit for \\x");
        yield token.bytes;
        continue;
      }
      if (token.kind === "invalid" || token.kind === "missing") {
        const message =
          token.kind === "invalid"
            ? `\`${token.character}': invalid format character`
            : "`%': missing format character";
        context.warn(message);
        fail();
        return;
      }

      let flags: ConversionFlags = token.flags;
      let width = 0;
      if (token.width === "argument") {
        const value = Number(integer(operands.next()));
        if (value < 0) flags = { ...flags, minus: true };
        width = Math.abs(value);
      } else if (token.width !== null) width = token.width;
      let precision: number | null = null;
      if (token.precision === "argument") {
        const value = Number(integer(operands.next()));
        precision = value < 0 ? null : value;
      } else precision = token.precision;
      // Width and precision size the field; it fails rather than truncates.
      const release = context.fs.retained.retain(Math.max(width, precision ?? 0), "printf field");
      try {
        const operand = operands.next();
        const { conversion } = token;
        if (conversion === "s" || conversion === "c") {
          let bytes = encode(operand ?? "");
          if (conversion === "c") bytes = Uint8Array.of(bytes[0] ?? 0);
          else if (precision !== null) bytes = bytes.subarray(0, precision);
          yield padBytes(bytes, flags, width);
        } else if (conversion === "b") {
          const expanded = expandArgument(operand ?? "", context);
          let bytes = expanded.bytes;
          if (precision !== null) bytes = bytes.subarray(0, precision);
          yield expanded.stopped ? bytes : padBytes(bytes, flags, width);
          if (expanded.stopped) return;
        } else if (
          conversion === "f" ||
          conversion === "F" ||
          conversion === "e" ||
          conversion === "E" ||
          conversion === "g" ||
          conversion === "G"
        ) {
          yield encode(formatFloat(float(operand), conversion, flags, width, precision));
        } else {
          const value = integer(operand);
          const shown = conversion === "d" || conversion === "i" ? value : unsigned(value);
          yield encode(formatInteger(shown, conversion, flags, width, precision));
        }
      } finally {
        release();
      }
    }
  } while (consumes && operands.remaining);
}

function padBytes(bytes: Uint8Array, flags: ConversionFlags, width: number): Uint8Array {
  if (bytes.length >= width) return bytes;
  const fill = encode(pad("", "", { ...flags, zero: false }, width - bytes.length, false));
  const out = new Uint8Array(width);
  if (flags.minus) {
    out.set(bytes);
    out.set(fill, bytes.length);
  } else {
    out.set(fill);
    out.set(bytes, fill.length);
  }
  return out;
}

/** `%b`: the argument's escapes, as `echo -e` reads them; `\c` ends all output. */
function expandArgument(
  text: string,
  context: CommandContext,
): { bytes: Uint8Array; stopped: boolean } {
  const out: number[] = [];
  let index = 0;
  while (index < text.length) {
    if (text.charAt(index) !== "\\") {
      const point = text.codePointAt(index) ?? 0;
      const char = String.fromCodePoint(point);
      out.push(...encode(char));
      index += char.length;
      continue;
    }
    const sequence = readEscape(text, index, "argument");
    if (sequence.kind === "stop") return { bytes: Uint8Array.from(out), stopped: true };
    if (sequence.kind === "badEscape") context.warn("missing hex digit for \\x");
    out.push(...sequence.bytes);
    index = sequence.end;
  }
  return { bytes: Uint8Array.from(out), stopped: false };
}
