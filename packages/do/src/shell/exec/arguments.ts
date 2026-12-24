// Word expansion for command arguments, redirection targets, assignment
// values, and here-text: braces and tildes (sync), then parameters and
// substitutions (async, `expansion/segments.ts`), then field splitting and
// pathname expansion.

import { join, normalize } from "../../fs/path.js";
import { expandTildes } from "../plan/tilde.js";
import type { Argument, FlatPart } from "../plan/types.js";
import { flatParts, generateWords, hasBraces } from "./braces.js";
import { ShellLimitError } from "./context.js";
import { fieldHasGlob, fieldPattern, fieldText, splitFields } from "./expansion/fields.js";
import {
  type Expansion,
  homeOf,
  joinSegments,
  type Parameters,
  patternText,
  resolveParts,
  type Segment,
} from "./expansion/segments.js";
import {
  compileGlob,
  escapeGlob,
  hasGlobMetacharacter,
  literalPrefix,
  sqlGlobFor,
  unescapeGlob,
} from "./glob.js";
import { hasParentStep, type PathBase, parentStepEnd, resolve } from "./operand-path.js";
import { utf8Bytes } from "./utf8.js";

export const ARGUMENT_COUNT_MAX = 10_000;
// A run that never ends would hold the Durable Object until the isolate's CPU
// limit kills it (ADR-0027). Loop passes and function calls share one count,
// sized by the same ceiling as argv.
export const ITERATION_MAX = ARGUMENT_COUNT_MAX;
const PATH_PAGE_MAX = 1_000;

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

/**
 * The paths a pattern matches. A `..` before the first metacharacter leads where
 * the kernel takes it, and stays in each match as typed. One after a
 * metacharacter is still read as text.
 */
function* expandGlob(pattern: string, base: PathBase): Generator<string> {
  const end = parentStepEnd(pattern);
  if (end === -1 || hasGlobMetacharacter(pattern.slice(0, end))) {
    yield* matchGlob(pattern, base);
    return;
  }
  const parent = unescapeGlob(pattern.slice(0, end));
  const directory = resolve(base, parent);
  if (hasParentStep(directory)) return;
  const rest = pattern.slice(end);
  const name = rest.replace(/^\/+/, "");
  const prefix = `${parent}${rest.slice(0, rest.length - name.length)}`;
  for (const match of matchGlob(name, { fs: base.fs, cwd: directory })) yield `${prefix}${match}`;
}

/**
 * Paths matching `pattern`, relative to `cwd` when the pattern is relative.
 *
 * The SQL GLOB narrows and JS decides, because SQLite's `*` crosses `/` and
 * a shell's does not. Over the ceiling the narrowing is dropped and the
 * subtree is scanned instead — correct either way, only slower.
 */
function* matchGlob(pattern: string, { fs, cwd }: PathBase): Generator<string> {
  const isAbsolute = pattern.startsWith("/");
  // The working directory is a literal; only the pattern may hold metacharacters.
  const absolute = isAbsolute ? normalize(pattern) : join(escapeGlob(cwd), pattern);
  const literal = literalPrefix(pattern);
  const directory = literal.includes("/") ? literal.slice(0, literal.lastIndexOf("/")) : "";
  const root = isAbsolute ? normalize(directory || "/") : join(cwd, directory);
  const matcher = compileGlob(absolute);
  const displayRoot = isAbsolute ? null : directory;

  const sql = sqlGlobFor(absolute);
  if (sql !== null) {
    let after: string | undefined;
    for (;;) {
      const page = fs.globPage(
        root,
        sql,
        after === undefined ? { limit: PATH_PAGE_MAX } : { after, limit: PATH_PAGE_MAX },
      );
      for (const path of page.paths) {
        if (matcher.test(path)) yield projectGlobMatch(path, root, displayRoot);
      }
      if (page.next === null) return;
      after = page.next;
    }
  }

  let after: string | undefined;
  for (;;) {
    const page = fs.scan(
      root,
      after === undefined ? { limit: PATH_PAGE_MAX } : { after, limit: PATH_PAGE_MAX },
    );
    for (const entry of page) {
      if (matcher.test(entry.path)) yield projectGlobMatch(entry.path, root, displayRoot);
    }
    if (page.length < PATH_PAGE_MAX) return;
    after = page[page.length - 1]?.path;
    if (after === undefined) return;
  }
}

function projectGlobMatch(path: string, root: string, displayRoot: string | null): string {
  if (displayRoot === null) return path;
  const suffix = root === "/" ? path.slice(1) : path.slice(root.length + 1);
  if (displayRoot === "") return suffix;
  return `${displayRoot}/${suffix}`;
}
