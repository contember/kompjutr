// Parameter expansion and command substitution, left to right as Bash
// performs them, into segments that remember how each piece may split and
// match paths. A `${NAME:=word}` assignment is visible to the expansions after
// it, and each substitution updates `$?` before the next one runs.

import { ShellSyntaxError } from "../../parse/ast.js";
import { expandTildes } from "../../plan/tilde.js";
import type { FlatPart, Plan } from "../../plan/types.js";
import type { BoundedFs } from "../context.js";
import type { WorkingDirectory } from "../files/directory.js";
import { escapeGlob } from "../glob.js";
import { utf8Bytes } from "../utf8.js";
import { ArithmeticError, ArithmeticRefusal, evaluateArithmetic } from "./arithmetic.js";
import { ExpansionFailure } from "./failure.js";
import {
  changeCase,
  type ReplacementPiece,
  replace,
  substring,
  trim,
  Units,
} from "./operations.js";

export { ExpansionFailure } from "./failure.js";

/**
 * `literal`: unquoted source text, which neither splits nor matches paths
 * (its glob characters are `glob` segments). `quoted`: quoted text or a quoted
 * expansion; it keeps an empty field. `split`: an unquoted expansion result,
 * which splits on IFS and matches paths.
 */
export interface Segment {
  readonly value: string;
  /** `break` ends a field between two parameters of `"$@"`; as text it is a space. */
  readonly mode: "literal" | "quoted" | "glob" | "split" | "break";
}

/** The values `$NAME` and `$?` expand to. */
export interface Parameters {
  /** A set parameter's value, or undefined when it is unset. */
  value(name: string): string | undefined;
  /** `$1`…, which `"$@"` expands to one field each. */
  positional(): readonly string[];
  /** `${NAME:=word}`. */
  assign(name: string, value: string): void;
  /** `set -u`: expanding an unset parameter fails. */
  readonly nounset: boolean;
}

/** A command substitution's output, trailing newlines removed, and its reservation. */
export interface Captured {
  readonly text: string;
  release(): void;
}

/** What word expansion reads and runs. */
export interface Expansion {
  readonly fs: BoundedFs;
  readonly directory: WorkingDirectory;
  readonly parameters: Parameters;
  /** Runs the list in a subshell and captures its stdout; updates `$?`. */
  substitute(body: Plan): Promise<Captured>;
}

/**
 * Every segment of `parts` in order. Reservations of substitution output are
 * appended to `held`, for the caller to release once the word is used. In the
 * word of an unquoted `${NAME:-word}`, unquoted text splits like an expansion.
 */
export async function resolveParts(
  parts: readonly FlatPart[],
  expansion: Expansion,
  held: Array<() => void>,
  operand = false,
): Promise<Segment[]> {
  const segments: Segment[] = [];
  for (const part of parts) {
    switch (part.kind) {
      case "literal":
        segments.push({
          value: part.value,
          mode: part.quoted ? "quoted" : operand ? "split" : "literal",
        });
        break;
      case "glob":
        segments.push({ value: part.value, mode: "glob" });
        break;
      case "parameter":
        if (part.name === "@" && part.quoted) {
          segments.push(...allPositional(expansion.parameters));
          break;
        }
        segments.push(expanded(parameterValue(expansion.parameters, part.name), part.quoted));
        break;
      case "length": {
        const value = parameterValue(expansion.parameters, part.name);
        segments.push(expanded(String(length(value, expansion.parameters)), part.quoted));
        break;
      }
      case "substitution": {
        const captured = await expansion.substitute(part.body);
        held.push(() => captured.release());
        segments.push(expanded(captured.text, part.quoted));
        break;
      }
      case "conditional":
        segments.push(...(await conditional(part, expansion, held)));
        break;
      case "arithmetic": {
        const value = await arithmetic(part.parts, expansion, held, "");
        segments.push(expanded(String(value), part.quoted));
        break;
      }
      case "trim":
      case "replace":
      case "substring":
      case "case":
        segments.push(expanded(await rewrite(part, expansion, held), part.quoted));
        break;
    }
  }
  return segments;
}

/** `"$@"`: one field per parameter, and no field at all when there are none. */
function allPositional(parameters: Parameters): Segment[] {
  const segments: Segment[] = [];
  for (const [index, value] of parameters.positional().entries()) {
    if (index > 0) segments.push({ value: " ", mode: "break" });
    segments.push({ value, mode: "quoted" });
  }
  return segments;
}

export function joinSegments(segments: readonly Segment[]): string {
  let text = "";
  for (const segment of segments) text += segment.value;
  return text;
}

export function parameterValue(parameters: Parameters, name: string): string {
  const value = parameters.value(name);
  if (value !== undefined) return value;
  if (parameters.nounset) {
    // Bash names a positional parameter with its `$`.
    const shown = /^[0-9]/.test(name) ? `$${name}` : name;
    throw new ExpansionFailure(`${shown}: unbound variable`);
  }
  return "";
}

export function homeOf(parameters: Parameters): () => string {
  return () => {
    const value = parameters.value("HOME");
    if (value === undefined) {
      // Bash would fall back to the passwd entry, which this runtime does not have.
      throw new ShellSyntaxError("tilde expansion", "tilde expansion needs HOME in the run env", 0);
    }
    return value;
  };
}

async function conditional(
  part: Extract<FlatPart, { readonly kind: "conditional" }>,
  expansion: Expansion,
  held: Array<() => void>,
): Promise<Segment[]> {
  const parameters = expansion.parameters;
  const value = parameters.value(part.name);
  const colon = part.operator.startsWith(":");
  const missing = value === undefined || (colon && value === "");
  const word = async (): Promise<Segment[]> => {
    const parts = expandTildes(part.word, "word", homeOf(parameters));
    const segments = await resolveParts(parts, expansion, held, !part.quoted);
    // A quoted expansion is one field even when it expands to nothing.
    return part.quoted ? [...segments, { value: "", mode: "quoted" }] : segments;
  };
  const current = (): Segment[] => [expanded(value ?? "", part.quoted)];

  switch (part.operator) {
    case "-":
    case ":-":
      return missing ? word() : current();
    case "+":
    case ":+":
      return missing ? (part.quoted ? [{ value: "", mode: "quoted" }] : []) : word();
    case "=":
    case ":=": {
      if (!missing) return current();
      // Bash refuses before it expands the word.
      if (/^[0-9]/.test(part.name)) {
        throw new ExpansionFailure(`$${part.name}: cannot assign in this way`, 1);
      }
      const assigned = joinSegments(await word());
      parameters.assign(part.name, assigned);
      return [expanded(assigned, part.quoted)];
    }
    case "?":
    case ":?": {
      if (!missing) return current();
      const message = joinSegments(await word());
      const fallback = colon ? "parameter null or not set" : "parameter not set";
      throw new ExpansionFailure(`${part.name}: ${message === "" ? fallback : message}`);
    }
  }
}

type Rewrite = Extract<FlatPart, { readonly kind: "trim" | "replace" | "substring" | "case" }>;

/** `${NAME#…}`, `${NAME/…}`, `${NAME:…}`, and `${NAME^…}`. */
async function rewrite(
  part: Rewrite,
  expansion: Expansion,
  held: Array<() => void>,
): Promise<string> {
  const parameters = expansion.parameters;
  const utf8 = utf8Locale(parameters);
  const units = Units.of(parameterValue(parameters, part.name), utf8);
  const resolve = (parts: readonly FlatPart[]): Promise<Segment[]> =>
    resolveParts(expandTildes(parts, "word", homeOf(parameters)), expansion, held);
  switch (part.kind) {
    case "trim":
      return trim(units, units.encode(patternText(await resolve(part.pattern))), part.operator);
    case "case": {
      const pattern = units.encode(patternText(await resolve(part.pattern)));
      return changeCase(units, pattern, part.operator, utf8);
    }
    case "replace": {
      const pattern = units.encode(patternText(await resolve(part.pattern)));
      const pieces =
        part.replacement === null ? [] : replacementPieces(await resolve(part.replacement), units);
      return replace(units, pattern, part.operator, pieces);
    }
    case "substring": {
      const prefix = `${part.name}: `;
      const offset = await arithmetic(part.offset, expansion, held, prefix);
      if (part.length === null) return substring(units, offset, null);
      const text = joinSegments(await resolveParts(part.length, expansion, held));
      return substring(units, offset, { value: evaluate(text, parameters, prefix), text });
    }
  }
}

/** Quoted text matches itself; unquoted text and unquoted expansions are pattern. */
export function patternText(segments: readonly Segment[]): string {
  let pattern = "";
  for (const segment of segments) {
    if (segment.mode === "glob" || segment.mode === "split") pattern += segment.value;
    // Unquoted text keeps a `]`, which may close a class a `[` opened.
    else pattern += escapeGlob(segment.value, segment.mode === "quoted");
  }
  return pattern;
}

/**
 * An unquoted `&` in a replacement stands for the match. In an unquoted
 * expansion's value a backslash also quotes a `&` or a backslash.
 */
function replacementPieces(segments: readonly Segment[], units: Units): ReplacementPiece[] {
  const pieces: ReplacementPiece[] = [];
  let text = "";
  const flush = (): void => {
    if (text !== "") pieces.push(units.encode(text));
    text = "";
  };
  for (const segment of segments) {
    if (segment.mode === "quoted") {
      text += segment.value;
      continue;
    }
    const value = segment.value;
    for (let index = 0; index < value.length; index++) {
      const char = value.charAt(index);
      const next = value.charAt(index + 1);
      if (segment.mode === "split" && char === "\\" && (next === "&" || next === "\\")) {
        text += next;
        index++;
      } else if (char === "&") {
        flush();
        pieces.push({ match: true });
      } else {
        text += char;
      }
    }
  }
  flush();
  return pieces;
}

/** `$(( … ))` or a substring bound: the text expands, then evaluates. */
async function arithmetic(
  parts: readonly FlatPart[],
  expansion: Expansion,
  held: Array<() => void>,
  prefix: string,
): Promise<bigint> {
  const text = joinSegments(await resolveParts(parts, expansion, held));
  return evaluate(text, expansion.parameters, prefix);
}

function evaluate(text: string, parameters: Parameters, prefix: string): bigint {
  try {
    return evaluateArithmetic(text, parameters);
  } catch (error) {
    if (error instanceof ArithmeticError) {
      if (error.unbound) throw new ExpansionFailure(error.message);
      throw new ExpansionFailure(prefix + error.message, 1);
    }
    if (error instanceof ArithmeticRefusal) {
      throw new ShellSyntaxError("arithmetic expansion", error.message, 0);
    }
    throw error;
  }
}

export function utf8Locale(parameters: Parameters): boolean {
  const locale = [
    parameters.value("LC_ALL"),
    parameters.value("LC_CTYPE"),
    parameters.value("LANG"),
  ].find((candidate) => candidate !== undefined && candidate !== "");
  return locale !== undefined && /utf-?8/i.test(locale);
}

/** Characters under a UTF-8 locale, bytes under any other, as Bash counts `${#NAME}`. */
function length(value: string, parameters: Parameters): number {
  if (!utf8Locale(parameters)) return utf8Bytes(value);
  let characters = 0;
  for (const _character of value) characters++;
  return characters;
}

function expanded(value: string, quoted: boolean): Segment {
  return { value, mode: quoted ? "quoted" : "split" };
}
