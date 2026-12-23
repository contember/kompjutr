// The files a recursive search reads: discovery by path or by content, the
// batched reads behind it, and the filters that decide what is searched.

import { comparePaths } from "../../../fs/path.js";
import type { RealPath, RegularFileHandle } from "../../../fs/types.js";
import type { BoundedFs } from "../../exec/context.js";
import { GLOB_PATTERN_MAX_BYTES } from "../../exec/glob.js";
import type { SearchRequest } from "./search.js";

const PAGE_MAX = 1_000;

interface FoundFile {
  readonly path: string;
  /**
   * Null when the database proved the file contains the needle and the
   * caller said it did not need the content — `grep -l` over a literal
   * pattern never reads a byte of the files it names.
   */
  readonly bytes: Uint8Array | null;
}

/**
 * Every candidate file under `root`, read in batches.
 *
 * The SQL GLOB narrows and JS decides. SQLite's `*` crosses `/`, which for a
 * recursive search is exactly the wanted semantic, so `<root>/*<tail>` is
 * both a legal narrowing and usually the exact set. Over the platform's
 * 50-byte pattern ceiling the narrowing degrades to `*` — a superset, still
 * bounded by the subtree range — and JS filters as before.
 */
export function* walk(
  fs: BoundedFs,
  realRoot: RealPath,
  request: SearchRequest,
  include: ReadonlyArray<{ test(path: string): boolean }>,
  exclude: ReadonlyArray<{ test(path: string): boolean }>,
  needsBytes: boolean,
): Generator<FoundFile, void, undefined> {
  const sqlPattern = narrowing(realRoot, request.include);

  // The predicate returns the files that match, so a mode whose output
  // depends on the files that do *not* cannot use it: GNU's `-c` prints
  // `path:0` for every file searched, and `-L` is the complement outright.
  // rg's `-c` lists only matches, so it keeps the fast path. The first of
  // those was found by the equivalence test in tests/shell/pushdown.test.ts,
  // which is what that suite is for.
  const complementary =
    request.mode === "files-without-match" || (request.mode === "count" && request.zeroCounts);
  // JSON statistics include candidates without matches and skipped binaries.
  if (request.literal !== null && !complementary && !request.json) {
    yield* walkByContent(fs, realRoot, sqlPattern, request, include, exclude, needsBytes);
    return;
  }
  // Always a full page.
  //
  // An earlier revision seeded the first page at `2 * limitHint`, on the
  // strength of a Wave A probe whose fixture matched every other file. That
  // was the wrong lesson: discovery costs ONE statement whatever the page
  // size, so a small page only buys more round trips, and at a realistic
  // match density (one file in ten) `grep … | head -20` measured *more*
  // expensive than the unbounded search it was supposed to beat. The
  // bounding comes from the consumer refusing to pull, further down.
  const limit = PAGE_MAX;
  let after: RealPath | undefined;

  for (;;) {
    const page = fs.discoverFiles(
      realRoot,
      sqlPattern,
      after === undefined ? { limit } : { after, limit },
    );
    if (page.handles.length === 0) return;

    const wanted: RegularFileHandle[] = [];
    for (const handle of page.handles) {
      if (accepted(handle.path, realRoot, request, include, exclude)) wanted.push(handle);
    }

    yield* read(fs, wanted);

    if (page.next === null) return;
    after = page.next;
  }
}

/**
 * The pushed-down path: the database decides which files contain the needle.
 *
 * `matched` handles are proven and need no read unless the caller wants the
 * lines. `undecided` handles span more than one chunk, where a needle can
 * straddle a boundary and `instr` cannot rule them out — those are always
 * read and checked, so the answer matches what a full pass would give.
 */
function* walkByContent(
  fs: BoundedFs,
  realRoot: RealPath,
  sqlPattern: string,
  request: SearchRequest,
  include: ReadonlyArray<{ test(path: string): boolean }>,
  exclude: ReadonlyArray<{ test(path: string): boolean }>,
  needsBytes: boolean,
): Generator<FoundFile, void, undefined> {
  const needle = request.literal;
  if (needle === null) return;
  let after: RealPath | undefined;

  // rg skips a binary file a walk turned up. Asking the database to drop
  // them keeps that free: finding out in the isolate would mean reading
  // every candidate, which is the cost the predicate exists to avoid.
  const excludeBinary = request.walkedBinaries === "skip";

  for (;;) {
    const page = fs.discoverFilesContaining(
      realRoot,
      sqlPattern,
      needle,
      after === undefined
        ? { limit: PAGE_MAX, excludeBinary }
        : { after, limit: PAGE_MAX, excludeBinary },
    );

    const keep = (handle: RegularFileHandle): boolean =>
      accepted(handle.path, realRoot, request, include, exclude);
    const proven = page.matched.filter(keep);
    const unread = page.undecided.filter(keep);

    // A proven file still needs its bytes when the caller wants lines; an
    // undecided one always does. rg's come out in path order; grep's keep the
    // order they always had, undecided files last.
    if (needsBytes) {
      const toRead = [...proven, ...unread];
      if (excludeBinary) toRead.sort((left, right) => comparePaths(left.path, right.path));
      yield* read(fs, toRead);
    } else if (excludeBinary) {
      yield* inPathOrder(proven, unread, read(fs, unread));
    } else {
      for (const handle of proven) yield { path: handle.path, bytes: null };
      yield* read(fs, unread);
    }

    if (page.next === null) return;
    after = page.next;
  }
}

/** Merge proven files, which are not read, with the undecided ones, read no sooner than due. */
function* inPathOrder(
  proven: readonly RegularFileHandle[],
  unread: readonly RegularFileHandle[],
  files: Generator<FoundFile, void, undefined>,
): Generator<FoundFile, void, undefined> {
  let at = 0;
  function* provenBefore(path: string | undefined): Generator<FoundFile, void, undefined> {
    for (; at < proven.length; at++) {
      const handle = proven[at];
      if (handle === undefined) return;
      if (path !== undefined && comparePaths(handle.path, path) > 0) return;
      yield { path: handle.path, bytes: null };
    }
  }
  yield* provenBefore(unread[0]?.path);
  for (const file of files) {
    yield* provenBefore(file.path);
    yield file;
  }
  yield* provenBefore(undefined);
}

/** Read a set of handles in budget-sized batches. */
function* read(
  fs: BoundedFs,
  handles: readonly RegularFileHandle[],
): Generator<FoundFile, void, undefined> {
  let pending: readonly RegularFileHandle[] = handles;
  while (pending.length > 0) {
    const first = pending[0];
    if (first !== undefined && first.size > fs.retained.available) {
      const release = fs.retained.retain(first.size, "search file batch");
      release();
    }
    const batch = fs.readFileHandles(pending, {
      budget: Math.max(1, Math.min(fs.readBudget, fs.retained.available)),
    });
    let held = 0;
    for (const bytes of batch.files.values()) held += bytes.length;
    const release = fs.retained.retain(held, "search file batch");
    try {
      for (const handle of pending) {
        const bytes = batch.files.get(handle.path);
        if (bytes !== undefined) yield { path: handle.path, bytes };
      }
    } finally {
      release();
    }
    pending = batch.remaining;
  }
}

/** A SQL GLOB that is always a superset of what the request wants. */
function narrowing(root: RealPath, include: readonly string[]): string {
  const only = include.length === 1 ? include[0] : undefined;
  if (only === undefined) return "*";
  // The longest trailing run with no metacharacter — `*.ts` gives `.ts`.
  const tail = /[^*?[\]]*$/.exec(only)?.[0] ?? "";
  if (tail === "") return "*";
  const candidate = `${root === "/" ? "" : root}/*${tail}`;
  return new TextEncoder().encode(candidate).length > GLOB_PATTERN_MAX_BYTES ? "*" : candidate;
}

function accepted(
  path: string,
  root: RealPath,
  request: SearchRequest,
  include: ReadonlyArray<{ test(path: string): boolean }>,
  exclude: ReadonlyArray<{ test(path: string): boolean }>,
): boolean {
  if (request.skipHidden) {
    const segments = path.slice(root === "/" ? 1 : root.length + 1).split("/");
    const name = segments.pop() ?? "";
    // A hidden directory is pruned outright: rg never descends into it, so
    // no glob can whitelist what is inside. A hidden *file* is a different
    // case — an explicit `-g`/`-t` filter overrides the skip, and matching
    // that filter is checked below.
    if (segments.some((segment) => segment.startsWith("."))) return false;
    if (name.startsWith(".") && request.include.length === 0) return false;
  }
  if (exclude.some((matcher) => matcher.test(path))) return false;
  if (include.length > 0 && !include.some((matcher) => matcher.test(path))) return false;
  return true;
}
