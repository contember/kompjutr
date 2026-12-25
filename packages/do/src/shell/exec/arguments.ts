// Word expansion for command arguments, redirection targets, assignment
// values, and here-text: braces and tildes (sync), then parameters and
// substitutions (async, `expansion/segments.ts`), then field splitting and
// pathname expansion.

import { hasErrorCode } from "../../fs/errors.js";
import { basename, dirname, join } from "../../fs/path.js";
import { expandTildes } from "../plan/tilde.js";
import type { Argument, FlatPart } from "../plan/types.js";
import { flatParts, generateWords, hasBraces } from "./braces.js";
import { type BoundedFs, ShellLimitError } from "./context.js";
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
import { here, type Place, resolve } from "./files/directory.js";
import {
  compileGlob,
  escapeGlob,
  hasGlobMetacharacter,
  splitLiteralDirectory,
  sqlGlobFor,
} from "./glob.js";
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
 * The names `pattern` matches, spelled as Bash spells them.
 *
 * A component `.`, `..` or an empty one behind a metacharacter is not matched but
 * walked: it keeps only the directories before it, and `..` leaves the directory a link
 * leads to. Read as text, `d?/../f` would hand a command files Bash does not.
 */
function* expandGlob(pattern: string, place: Place): Generator<string> {
  const { typed, rest } = splitLiteralDirectory(pattern);
  const root = typed === "" ? here(place) : resolve(place, typed);
  const parts = rest.split("/");
  const cut = parts.findIndex((part) => part === "" || part === "." || part === "..");
  if (cut < 0) {
    for (const name of namesBelow(root, typed, rest, place.fs)) yield `${typed}${name}`;
    return;
  }
  const isDirectory = directoryTest(place.fs);
  const tail = parts.slice(cut).join("/");
  const literal = splitLiteralDirectory(`${tail}/*`).typed.slice(0, -1);
  const isWalk = parts.slice(cut).every((part) => part === "" || part === "." || part === "..");
  for (const name of namesBelow(root, typed, parts.slice(0, cut).join("/"), place.fs)) {
    if (!isDirectory(join(root, name))) continue;
    const found = `${typed}${name}`;
    if (hasGlobMetacharacter(tail)) yield* expandGlob(`${escapeGlob(found)}/${tail}`, place);
    else if (isWalk || isThere(place, `${found}/${literal}`)) yield `${found}/${literal}`;
  }
}

function isThere(place: Place, name: string): boolean {
  const path = resolve(place, name);
  if (!/\/\.?$/.test(name)) return place.fs.stat(path) !== null;
  try {
    return place.fs.statTarget(path)?.type === "dir";
  } catch (error) {
    if (hasErrorCode(error, "ELOOP")) return false;
    throw error;
  }
}

/**
 * Names under `root`, spelled from it. The store names entries by their real path, so
 * below a linked directory nothing matches the path as typed. Only a pattern without a
 * match pays for finding that out.
 */
function* namesBelow(
  root: string,
  typed: string,
  pattern: string,
  fs: BoundedFs,
): Generator<string> {
  let matched = false;
  try {
    for (const path of matchesBelow(root, join(escapeGlob(root), pattern), fs)) {
      matched = true;
      yield below(root, path);
    }
  } catch (error) {
    // Below a loop of links there is nothing to match.
    if (hasErrorCode(error, "ELOOP")) return;
    throw error;
  }
  // The working directory is a real path already.
  if (matched || typed === "") return;
  const real = realDirectory(fs, root);
  if (real === null || real === root) return;
  for (const path of matchesBelow(real, join(escapeGlob(real), pattern), fs)) {
    yield below(real, path);
  }
}

/** Whether a path is a directory, or a link to one: one listing per parent, one lookup per link. */
function directoryTest(fs: BoundedFs): (path: string) => boolean {
  const listings = new Map<string, ReadonlyMap<string, string>>();
  return (path) => {
    const parent = dirname(path);
    let types = listings.get(parent);
    if (types === undefined) {
      types = new Map(fs.readdir(parent).map((entry) => [entry.name, entry.type]));
      listings.set(parent, types);
    }
    const type = types.get(basename(path));
    if (type !== "symlink") return type === "dir";
    try {
      return fs.statTarget(path)?.type === "dir";
    } catch (error) {
      if (hasErrorCode(error, "ELOOP")) return false;
      throw error;
    }
  };
}

function below(root: string, path: string): string {
  return path.slice(root === "/" ? 1 : root.length + 1);
}

function realDirectory(fs: BoundedFs, path: string): string | null {
  try {
    return fs.realpath(path);
  } catch (error) {
    if (hasErrorCode(error, "ENOENT") || hasErrorCode(error, "ENOTDIR")) return null;
    if (hasErrorCode(error, "ELOOP")) return null;
    throw error;
  }
}

/**
 * Paths under `root` matching the absolute pattern.
 *
 * The SQL GLOB narrows and JS decides, because SQLite's `*` crosses `/` and
 * a shell's does not. Over the ceiling the narrowing is dropped and the
 * subtree is scanned instead — correct either way, only slower.
 */
function* matchesBelow(root: string, absolute: string, fs: BoundedFs): Generator<string> {
  const matcher = compileGlob(absolute);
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
        if (matcher.test(path)) yield path;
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
      if (matcher.test(entry.path)) yield entry.path;
    }
    if (page.length < PATH_PAGE_MAX) return;
    after = page[page.length - 1]?.path;
    if (after === undefined) return;
  }
}
