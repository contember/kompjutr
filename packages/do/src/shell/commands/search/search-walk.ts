// The files a recursive search reads: discovery by path or by content, the
// batched reads behind it, and the filters that decide what is searched.

import { comparePaths } from "../../../fs/path.js";
import type { RealPath, RegularFileHandle } from "../../../fs/types.js";
import type { BoundedFs } from "../../exec/context.js";
import { displayUnder } from "../../exec/display.js";
import { GLOB_PATTERN_MAX_BYTES } from "../../exec/glob.js";
import { openForRead } from "../operand.js";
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

/** A directory to search: where it is, and how the output names it. */
interface Tree {
  readonly real: RealPath;
  readonly shown: string;
}

type Accepts = (path: string) => boolean;

/** Every file searched under a directory, as the output names it; `fail` hears of trouble. */
export function* walk(
  fs: BoundedFs,
  tree: Tree,
  request: SearchRequest,
  fail: (message: string) => void,
): Generator<{ readonly shown: string; readonly bytes: Uint8Array | null }, void, undefined> {
  if (request.followLinks) {
    yield* walkThroughLinks(fs, tree, request, [], fail);
    return;
  }
  const accepts = request.files.under(tree.real, tree.shown);
  for (const { path, bytes } of walkTree(fs, tree.real, request, accepts)) {
    yield { shown: displayUnder(tree.shown, tree.real, path), bytes };
  }
}

/**
 * `grep -R`: a tree's own files, then what its links lead to. `above` holds the
 * directories on the way here, which GNU grep does not enter again.
 */
function* walkThroughLinks(
  fs: BoundedFs,
  tree: Tree,
  request: SearchRequest,
  above: readonly string[],
  fail: (message: string) => void,
): Generator<{ readonly shown: string; readonly bytes: Uint8Array | null }, void, undefined> {
  const { real, shown } = tree;
  const named = (path: string): string => displayUnder(shown, real, path);
  const loop = (path: string): void => request.warn(`${path}: warning: recursive directory loop`);
  if (above.includes(real)) {
    loop(shown);
    return;
  }
  const inside = (directory: string, path: string): boolean =>
    path === directory || path.startsWith(directory === "/" ? "/" : `${directory}/`);
  // The topmost ones; what is below them is not reached.
  const entered: string[] = [];
  for (const directory of above.toSorted(comparePaths)) {
    if (!inside(real, directory) || entered.some((outer) => inside(outer, directory))) continue;
    entered.push(directory);
    loop(named(directory));
  }
  const isEntered = (path: string): boolean => entered.some((directory) => inside(directory, path));

  const wanted = request.files.under(real, shown);
  const accepts = (path: string): boolean => !isEntered(path) && wanted(path);
  for (const { path, bytes } of walkTree(fs, real, request, accepts)) {
    yield { shown: named(path), bytes };
  }

  let after: string | undefined;
  for (;;) {
    const page = fs.globPage(real, "*", {
      ...(after === undefined ? {} : { after }),
      limit: PAGE_MAX,
      linksOnly: true,
    });
    for (const link of page.paths) {
      if (isEntered(link)) continue;
      const opened = openForRead(fs, link);
      if (opened.kind === "directory") {
        const way: string[] = [real];
        for (let end = link.indexOf("/", real === "/" ? 1 : real.length + 1); end > 0; ) {
          way.push(link.slice(0, end));
          end = link.indexOf("/", end + 1);
        }
        const next = { real: fs.realpath(link), shown: named(link) };
        yield* walkThroughLinks(fs, next, request, [...above, ...way], fail);
      } else if (!wanted(link)) {
        // Left out by its name, whatever it leads to.
      } else if (opened.kind === "unreadable") {
        // GNU grep reads no device it meets on a walk.
        if (fs.readlink(link) !== "/dev/null") fail(`${named(link)}: ${opened.reason}`);
      } else {
        const release = fs.retained.retain(opened.size, "linked search file");
        try {
          yield { shown: named(link), bytes: fs.readFile(link) };
        } finally {
          release();
        }
      }
    }
    if (page.next === null) return;
    after = page.next;
  }
}

/** Whether a directory holds any file the request would search. */
export function hasFiles(fs: BoundedFs, root: RealPath, request: SearchRequest): boolean {
  const accepts = request.files.under(root, "");
  for (const page of pages(fs, root, request)) {
    if (page.some(({ path }) => accepts(path))) return true;
  }
  return false;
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
function* walkTree(
  fs: BoundedFs,
  realRoot: RealPath,
  request: SearchRequest,
  accepts: Accepts,
): Generator<FoundFile, void, undefined> {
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
    yield* walkByContent(fs, realRoot, request, accepts);
    return;
  }
  for (const page of pages(fs, realRoot, request)) {
    yield* read(
      fs,
      page.filter(({ path }) => accepts(path)),
    );
  }
}

/**
 * The files the query finds, always by full pages.
 *
 * An earlier revision seeded the first page at `2 * limitHint`, on the
 * strength of a Wave A probe whose fixture matched every other file. That
 * was the wrong lesson: discovery costs ONE statement whatever the page
 * size, so a small page only buys more round trips, and at a realistic
 * match density (one file in ten) `grep … | head -20` measured *more*
 * expensive than the unbounded search it was supposed to beat. The
 * bounding comes from the consumer refusing to pull, further down.
 */
function* pages(
  fs: BoundedFs,
  root: RealPath,
  request: SearchRequest,
): Generator<readonly RegularFileHandle[], void, undefined> {
  const pattern = narrowing(root, request.files.suffix);
  let after: RealPath | undefined;
  for (;;) {
    const page = fs.discoverFiles(
      root,
      pattern,
      after === undefined ? { limit: PAGE_MAX } : { after, limit: PAGE_MAX },
    );
    yield page.handles;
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
  request: SearchRequest,
  accepts: Accepts,
): Generator<FoundFile, void, undefined> {
  const needle = request.literal;
  if (needle === null) return;
  const sqlPattern = narrowing(realRoot, request.files.suffix);
  // `-l` over a literal pattern needs no content at all: the database
  // already decided, and reading the file would only confirm it.
  const needsBytes = request.mode !== "files" || !request.literalDecides;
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

    const keep = (handle: RegularFileHandle): boolean => accepts(handle.path);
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
function narrowing(root: RealPath, suffix: string): string {
  if (suffix === "") return "*";
  const directory = root === "/" ? "" : root.replace(/[*?[]/g, "?");
  const candidate = `${directory}/*${suffix}`;
  return new TextEncoder().encode(candidate).length > GLOB_PATTERN_MAX_BYTES ? "*" : candidate;
}
