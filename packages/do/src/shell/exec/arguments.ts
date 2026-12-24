// Word expansion for command arguments, redirection targets, assignment
// values, and here-text: braces and tildes (sync), then parameters and
// substitutions (async, `expansion/segments.ts`), then field splitting and
// pathname expansion.

import { expandTildes } from "../plan/tilde.js";
import type { Argument, FlatPart } from "../plan/types.js";
import { flatParts, generateWords, hasBraces } from "./braces.js";
import { ShellLimitError } from "./context.js";
import { fieldHasGlob, fieldPattern, fieldText, splitFields } from "./expansion/fields.js";
import { expandGlob } from "./expansion/pathnames.js";
import {
  type Expansion,
  homeOf,
  joinSegments,
  type Parameters,
  patternText,
  resolveParts,
  type Segment,
} from "./expansion/segments.js";
import { utf8Bytes } from "./utf8.js";

export const ARGUMENT_COUNT_MAX = 10_000;
// A run that never ends would hold the Durable Object until the isolate's CPU
// limit kills it (ADR-0027). Loop passes and function calls share one count,
// sized by the same ceiling as argv.
export const ITERATION_MAX = ARGUMENT_COUNT_MAX;

export type { Captured, Expansion, Parameters } from "./expansion/segments.js";
export { ExpansionFailure } from "./expansion/segments.js";

/**
 * Counts loop passes and function calls across a whole run, subshells,
 * pipeline stages, and substitutions included.
 */
export class LoopBudget {
  #iterations = 0;

  /** `construct` names what is charged: `for`, `while`, `until`, or a function. */
  charge(construct: string): void {
    this.#iterations++;
    if (this.#iterations > ITERATION_MAX) {
      throw new ShellLimitError(
        "arguments",
        `${construct}: exceeded the run's limit of ${ITERATION_MAX} loop iterations and function calls`,
      );
    }
  }
}

export interface ExpandedArguments {
  readonly argv: readonly string[];
  release(): void;
}

export async function expandArguments(
  args: readonly Argument[],
  expansion: Expansion,
): Promise<ExpandedArguments> {
  const { fs } = expansion;
  const out: string[] = [];
  const releases: Array<() => void> = [];
  const push = (value: string): void => {
    if (out.length >= ARGUMENT_COUNT_MAX) throw argumentLimit();
    const valueBytes = utf8Bytes(value);
    releases.push(fs.retained.retain(valueBytes, "command arguments"));
    out.push(value);
  };

  try {
    for (const word of words(args, expansion.parameters)) {
      const held: Array<() => void> = [];
      try {
        const segments = await resolveParts(word.parts, expansion, held);
        if (word.kind === "declaration") {
          push(joinSegments(segments));
          continue;
        }
        for (const field of splitFields(segments)) {
          const value = fieldText(field);
          if (!fieldHasGlob(field)) {
            push(value);
            continue;
          }
          let matched = false;
          for (const match of expandGlob(fieldPattern(field), expansion)) {
            push(match);
            matched = true;
          }
          if (!matched) push(value);
        }
      } finally {
        for (const release of held) release();
      }
    }
  } catch (error) {
    for (const release of releases) release();
    throw error;
  }
  return {
    argv: out,
    release: () => {
      for (const release of releases) release();
    },
  };
}

/** A redirection target's one field, or null when it expands to none or several. */
export async function expandTarget(arg: Argument, expansion: Expansion): Promise<string | null> {
  const expanded = await expandArguments([arg], expansion);
  try {
    const first = expanded.argv[0];
    return expanded.argv.length === 1 && first !== undefined ? first : null;
  } finally {
    expanded.release();
  }
}

/**
 * One string, as an assignment value or here-text expands: tilde, parameter,
 * and command substitution, with no splitting or pathname expansion.
 */
export async function expandText(argument: Argument, expansion: Expansion): Promise<string> {
  return joinSegments(await expandSegments(argument, expansion));
}

/** A `case` pattern: expanded as text, its quoted parts matching only themselves. */
export async function expandPattern(argument: Argument, expansion: Expansion): Promise<string> {
  return patternText(await expandSegments(argument, expansion));
}

async function expandSegments(argument: Argument, expansion: Expansion): Promise<Segment[]> {
  const parts = expandTildes(
    flatParts(argument.parts),
    argument.kind,
    homeOf(expansion.parameters),
  );
  const held: Array<() => void> = [];
  try {
    return await resolveParts(parts, expansion, held);
  } finally {
    for (const release of held) release();
  }
}

function argumentLimit(): ShellLimitError {
  return new ShellLimitError(
    "arguments",
    `E2BIG: expanded argv exceeds ${ARGUMENT_COUNT_MAX} entries`,
  );
}

/**
 * Each argument's words after brace and tilde expansion. Brace-generated
 * words count against the argv ceiling as they arrive, so a generator that
 * yields only empty words is bounded too.
 */
function* words(
  args: readonly Argument[],
  parameters: Parameters,
): Generator<{ readonly kind: Argument["kind"]; readonly parts: readonly FlatPart[] }> {
  let generated = 0;
  for (const arg of args) {
    if (!hasBraces(arg.parts)) {
      yield {
        kind: arg.kind,
        parts: expandTildes(flatParts(arg.parts), arg.kind, homeOf(parameters)),
      };
      continue;
    }
    for (const word of generateWords(arg.parts)) {
      generated++;
      if (generated > ARGUMENT_COUNT_MAX) throw argumentLimit();
      yield { kind: "word", parts: expandTildes(word, "word", homeOf(parameters)) };
    }
  }
}
