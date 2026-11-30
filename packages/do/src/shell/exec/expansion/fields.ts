// Field splitting over resolved segments, with the fixed default IFS: space,
// tab, and newline. A script cannot change IFS (the planner refuses it).

import { escapeGlob, hasGlobMetacharacter } from "../glob.js";
import type { Segment } from "./segments.js";

export interface FieldPart {
  readonly value: string;
  readonly globActive: boolean;
  /** Quoted source text or a quoted expansion, as opposed to anything unquoted. */
  readonly quoted: boolean;
}

export type Field = readonly FieldPart[];

export function* splitFields(segments: readonly Segment[]): Generator<Field> {
  let field: FieldPart[] = [];
  let preserveEmpty = false;

  for (const segment of segments) {
    if (segment.mode === "break") {
      yield field;
      field = [];
      preserveEmpty = false;
      continue;
    }
    if (segment.mode === "literal" || segment.mode === "quoted") {
      if (segment.value !== "") {
        field.push({ value: segment.value, globActive: false, quoted: segment.mode === "quoted" });
      }
      preserveEmpty ||= segment.mode === "quoted";
      continue;
    }
    if (segment.mode === "glob") {
      field.push({ value: segment.value, globActive: true, quoted: false });
      continue;
    }

    const value = segment.value;
    let start = 0;
    for (let index = 0; index <= value.length; index++) {
      if (index < value.length && !isIfsWhitespace(value.charAt(index))) continue;
      if (index > start) {
        field.push({ value: value.slice(start, index), globActive: true, quoted: false });
      }
      if (index < value.length) {
        if (field.length > 0 || preserveEmpty) yield field;
        field = [];
        preserveEmpty = false;
        while (isIfsWhitespace(value.charAt(index + 1))) index++;
      }
      start = index + 1;
    }
  }

  if (field.length > 0 || preserveEmpty) yield field;
}

export function fieldText(field: Field): string {
  let value = "";
  for (const part of field) value += part.value;
  return value;
}

export function fieldPattern(field: Field): string {
  let pattern = "";
  let afterLiteralBackslash = false;
  for (const [index, part] of field.entries()) {
    if (!part.globActive) {
      // Bash leaves a quoted `*` or `?` active right after such a backslash.
      const active = afterLiteralBackslash && /^[*?]/.test(part.value) ? 1 : 0;
      pattern += part.value.slice(0, active) + escapeGlob(part.value.slice(active), part.quoted);
      afterLiteralBackslash = false;
      continue;
    }
    // An unpaired trailing backslash quotes unquoted text after it; before
    // quoted text Bash keeps it as a backslash.
    afterLiteralBackslash = field[index + 1]?.quoted === true && endsUnpaired(part.value);
    pattern += afterLiteralBackslash ? `${part.value}\\` : part.value;
  }
  return pattern;
}

function endsUnpaired(value: string): boolean {
  const run = /\\*$/.exec(value)?.[0].length ?? 0;
  return run % 2 === 1;
}

/**
 * Bash leaves a word alone when every metacharacter in it is quoted, and when
 * it ends in an unpaired backslash, a pattern no file can match.
 */
export function fieldHasGlob(field: Field): boolean {
  const final = field[field.length - 1];
  if (final === undefined || (final.globActive && endsUnpaired(final.value))) return false;
  return field.some((part) => part.globActive) && hasGlobMetacharacter(fieldPattern(field));
}

function isIfsWhitespace(value: string): boolean {
  return value === " " || value === "\t" || value === "\n";
}
