// The search engine. `grep` and `rg` are two flag surfaces over this one
// implementation — see docs/archive/plans/shell.md §5.1.
//
// The cost model is the whole point, and there are two of them.
//
// When the pattern is a plain substring — which is most of what agents
// search for — the match itself is a SQL predicate: `discoverFilesContaining`
// answers "which files contain these bytes" without the other files' content
// ever reaching the isolate. Over 6,000 files that measured 1 statement
// against 24, and on a Durable Object the heap it does not touch matters
// more than the statement it does not run.
//
// When the pattern is a real expression, SQLite has no regex to push down to,
// so it falls back to `discoverFiles` (one indexed statement per page) feeding
// `readFileHandles` (one statement per byte budget). Either way the generator
// is pulled lazily, so a consumer that stops — `| head -20` — stops it here.

import {
  type ByteStream,
  drainBounded,
  encode,
  firstNul,
  lines,
  NEWLINE,
  one,
} from "../../exec/bytes.js";
import type { BoundedFs } from "../../exec/context.js";
import { displayUnder } from "../../exec/display.js";
import { compileIncludeGlob, type GlobDialect } from "../../exec/glob.js";
import { compileRecordPattern } from "./regex.js";
import { DecodedInput, FILE_FIRST_READ, utf16Encoding, WHOLE_TEXT_PROBE } from "./search-input.js";
import { matchesAnywhere, testLine } from "./search-matches.js";
import { type LineLabel, type OnlyMatching, renderSelected } from "./search-output.js";
import { emitRecords, type JsonStats, jsonSummary, newJsonStats } from "./search-records.js";
import { searchStream } from "./search-stream.js";
import { withoutBom } from "./search-text.js";
import { walk } from "./search-walk.js";

export interface SearchRequest {
  readonly json?: boolean;
  readonly multiline?: boolean;
  readonly maxCount?: number;
  readonly pattern: RegExp;
  /** A file is searched directly; a directory is walked. */
  readonly roots: readonly SearchRoot[];
  readonly recursive: boolean;
  readonly include: readonly string[];
  readonly exclude: readonly string[];
  /** grep's `--include` follows fnmatch; rg's `-g` has rules of its own. */
  readonly globs: GlobDialect;
  /** Skip dotfiles and dot-directories. rg's default, grep's never. */
  readonly skipHidden: boolean;
  readonly invert: boolean;
  readonly mode: SearchMode;
  readonly lineNumbers: boolean;
  /** null lets the engine decide: on when more than one file is searched. */
  readonly withFilename: boolean | null;
  readonly before: number;
  readonly after: number;
  /** `-o`: matches replace whole lines. */
  readonly onlyMatching: OnlyMatching | null;
  /**
   * The pattern as plain bytes, when it is a substring rather than an
   * expression. Null disables the SQL predicate — as `-i` and `-v` must,
   * since `instr` is case-sensitive and cannot answer an inverted search.
   */
  readonly literal: Uint8Array | null;
  /**
   * Whether `-c` names files with no matches. GNU grep prints `path:0` for
   * every file it searched; rg lists only files that matched. The flag is
   * spelled the same and the output is not, which is why the engine is told
   * rather than left to guess.
   */
  readonly zeroCounts: boolean;
  /** A diagnostic for the surface's stderr — an unreadable path, so far. */
  warn(message: string): void;
  /**
   * Report a matching binary file, returning the stdout line if the surface
   * writes one. The two greps disagree about both text and stream: GNU
   * sends `grep: <path>: binary file matches` to stderr, rg writes its own
   * form to stdout. Neither ever lets the bytes themselves through, which
   * is the part that matters for an agent reading the pipe.
   */
  reportBinary(path: string, offset: number, withFilename: boolean): Uint8Array | null;
  /**
   * What to do with a binary file a *walk* turned up. rg drops it silently;
   * grep reports it. A file named on the command line is always searched by
   * both, so this only governs the walked ones.
   */
  readonly walkedBinaries: "report" | "skip";
  /** rg decodes a file by its byte order mark and drops the mark; GNU grep keeps the bytes. */
  readonly decodesBom: boolean;
}

export interface SearchRoot {
  readonly path: string;
  /** The operand as typed; results under it are printed relative to it. */
  readonly operand: string;
}

export type SearchMode = "content" | "files" | "files-without-match" | "count";

export interface SearchOutcome {
  readonly stream: ByteStream;
  /** Valid once the stream is drained: 2 after any failed path, else 0 on a match. */
  status(): number;
  matched(): boolean;
}

export function search(fs: BoundedFs, request: SearchRequest): SearchOutcome {
  // Tracked separately from output: `-c` prints `0` for a file with no
  // matches, so "something was written" is not "something matched".
  let matched = false;
  let failed = false;
  const noteMatch = (): void => {
    matched = true;
  };

  const stream = (async function* (): ByteStream {
    const stats = newJsonStats();
    const started = performance.now();
    if (request.maxCount === 0) return;
    const includeMatchers = request.include.map((glob) => compileIncludeGlob(glob, request.globs));
    const excludeMatchers = request.exclude.map((glob) => compileIncludeGlob(glob, request.globs));
    // Whether a name is printed follows what is *searched*, not what was
    // asked for: one explicit file gets no prefix even from rg, which is
    // recursive by default and would otherwise label every single-file run.
    const several = request.roots.length > 1;

    for (const { path: root, operand } of request.roots) {
      const stat = fs.stat(root);
      if (stat === null) {
        failed = true;
        request.warn(`${operand}: No such file or directory`);
        continue;
      }

      if (stat.type !== "dir") {
        if (stat.size > fs.retained.available) {
          fs.retained.retain(stat.size, "named search file");
        }
        const release = fs.retained.retain(stat.size, "named search file");
        try {
          const bytes = fs.readFile(root);
          // Named on the command line: searched whatever it holds.
          for await (const chunk of emit(
            operand,
            bytes,
            request,
            request.withFilename ?? several,
            noteMatch,
            "report",
            fs.retained,
            stats,
          )) {
            yield chunk;
          }
        } finally {
          release();
        }
        continue;
      }

      if (!request.recursive) {
        failed = true;
        request.warn(`${operand}: Is a directory`);
        continue;
      }

      // A walked directory always labels: the reader cannot tell otherwise.
      // `-l` over a literal pattern needs no content at all: the database
      // already decided, and reading the file would only confirm it.
      const needsBytes = request.mode !== "files" || request.literal === null;
      const realRoot = fs.realpath(root);
      const walked = walk(fs, realRoot, request, includeMatchers, excludeMatchers, needsBytes);
      for (const file of walked) {
        const shown = displayUnder(operand, realRoot, file.path);
        if (file.bytes === null) {
          noteMatch();
          yield encode(`${shown}\n`);
          continue;
        }
        for await (const chunk of emit(
          shown,
          file.bytes,
          request,
          request.withFilename ?? true,
          noteMatch,
          request.walkedBinaries,
          fs.retained,
          stats,
        )) {
          yield chunk;
        }
      }
    }
    if (request.json) yield jsonSummary(stats, performance.now() - started);
  })();

  return { stream, status: () => (failed ? 2 : matched ? 0 : 1), matched: () => matched };
}

/** One file's contribution to the output. */
async function* emit(
  path: string,
  stored: Uint8Array,
  request: SearchRequest,
  withFilename: boolean,
  noteMatch: () => void,
  binary: "report" | "skip",
  retained: BoundedFs["retained"],
  stats: JsonStats,
): AsyncGenerator<Uint8Array, void, undefined> {
  if (request.maxCount === 0) return;
  if (request.decodesBom && utf16Encoding(stored) !== null) {
    yield* emitUtf16(path, stored, request, withFilename, noteMatch, binary, retained, stats);
    return;
  }
  const bytes = request.decodesBom ? withoutBom(stored) : stored;
  // Only the line-printing mode substitutes a notice for the content. Both
  // real greps count and list a binary file exactly as they would a text
  // one — `-l` names it and `-c` counts it — because neither answer would
  // put a raw byte on stdout.
  if (request.mode === "content" || binary === "skip") {
    const nul = firstNul(bytes);
    if (nul >= 0) {
      if (binary === "skip") {
        if (request.json) stats.searches++;
        return;
      }
      if (request.json || request.multiline) {
        yield* emitRecords(path, bytes, request, withFilename, noteMatch, retained, stats);
        return;
      }
      if (!(await matchesAnywhere(bytes, request, retained))) return;
      noteMatch();
      const notice = request.reportBinary(path, nul, withFilename);
      if (notice !== null) yield notice;
      return;
    }
  }

  if (request.json || request.multiline) {
    yield* emitRecords(path, bytes, request, withFilename, noteMatch, retained, stats);
    return;
  }

  if (request.mode === "files" || request.mode === "files-without-match") {
    const hit = await matchesAnywhere(bytes, request, retained);
    // `-L` still exits 0 when the pattern was found: it changes which files
    // are named, not what counts as a match.
    if (hit) noteMatch();
    if (hit === (request.mode === "files")) yield encode(`${path}\n`);
    return;
  }

  const all: Uint8Array[] = [];
  for await (const text of lines(chunk(bytes))) all.push(text);
  const hits = new Set<number>();
  for (let index = 0; index < all.length; index++) {
    const text = all[index];
    if (text !== undefined && testLine(text, request, retained)) {
      hits.add(index);
      if (request.maxCount !== undefined && hits.size >= request.maxCount) break;
    }
  }

  if (hits.size > 0) noteMatch();

  if (request.mode === "count") {
    if (hits.size === 0 && !request.zeroCounts) return;
    yield encode(withFilename ? `${path}:${hits.size}\n` : `${hits.size}\n`);
    return;
  }

  const emitted = new Set<number>();
  let previous = -1;
  const label = (number: number): LineLabel => ({
    name: path,
    number,
    withFilename,
    lineNumbers: request.lineNumbers,
  });
  for (const index of hits) {
    const from = Math.max(0, index - request.before);
    const to = Math.min(all.length - 1, index + request.after);
    if (previous >= 0 && from > previous + 1 && (request.before > 0 || request.after > 0)) {
      yield encode("--\n");
    }
    for (let at = from; at <= to; at++) {
      if (emitted.has(at)) continue;
      emitted.add(at);
      const text = all[at];
      if (text === undefined) continue;
      previous = at;
      // `:` marks a line that matches, whoever's context window emitted it.
      // Keying on the hit being iterated printed the second of two adjacent
      // matches as a context line. Under `-o`, a line GNU grep drops still
      // counts toward where `--` falls.
      yield* renderSelected(
        label(at + 1),
        text,
        hits.has(at),
        request.invert,
        request.onlyMatching,
        retained,
      );
    }
  }
}

/**
 * A UTF-16 file is decoded one read at a time, so it costs no second copy in
 * memory. `--json`, and `-U` with a pattern that spans lines, need the whole
 * text; there the copy is held on the budget.
 */
async function* emitUtf16(
  path: string,
  stored: Uint8Array,
  request: SearchRequest,
  withFilename: boolean,
  noteMatch: () => void,
  binary: "report" | "skip",
  retained: BoundedFs["retained"],
  stats: JsonStats,
): AsyncGenerator<Uint8Array, void, undefined> {
  const policy = binary === "skip" ? "quit" : "convert";
  const record = request.multiline ? compileRecordPattern(request.pattern, true) : null;
  const spansLines = record !== null && (record.multiline || record.anchored);
  if (!request.json && !spansLines) {
    const found = searchStream(
      one(stored),
      {
        ...request,
        pattern: record?.pattern ?? request.pattern,
        name: path,
        withFilename,
        decoding: policy,
        firstRead: FILE_FIRST_READ,
      },
      retained,
    );
    for await (const chunk of found.stdout) {
      if (found.matched()) noteMatch();
      yield chunk;
    }
    if (found.matched()) noteMatch();
    return;
  }

  const input = new DecodedInput(one(stored), FILE_FIRST_READ);
  const text = spansLines ? input.raw() : input.read(policy);
  const held = await drainBounded(text, retained, "search decoded file");
  try {
    let content = held.bytes;
    let metNul = input.nulOffset;
    if (spansLines) {
      const nul = firstNul(content.subarray(0, WHOLE_TEXT_PROBE));
      if (nul >= 0) metNul = nul;
    }
    if (policy === "quit" && metNul !== null) {
      // Up to the NUL's read rg searches whole lines; a text searched as one it gives up.
      content = content.subarray(0, spansLines ? 0 : content.lastIndexOf(NEWLINE) + 1);
      if (content.length === 0) {
        if (request.json) stats.searches++;
        return;
      }
    }
    yield* emitRecords(path, content, request, withFilename, noteMatch, retained, stats, {
      compiled: spansLines ? { ...record, multiline: true } : record,
      metNul,
      atMatch: spansLines ? policy : null,
    });
  } finally {
    held.release();
  }
}

function* chunk(bytes: Uint8Array): ByteStream {
  yield bytes;
}
