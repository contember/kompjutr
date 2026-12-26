// The `grep` surface. Defaults are GNU grep's: not recursive, dotfiles
// searched, BRE unless `-E`. See docs/archive/plans/shell.md §5.1 for the six ways
// this differs from `rg`, which shares the engine below it.

import { decode, drainBounded, empty } from "../../exec/bytes.js";
import { type Command, type CommandContext, type CommandResult, fail } from "../../exec/context.js";
import { here, resolve } from "../../exec/files/directory.js";
import { count, parseFlags, UsageError } from "../flags.js";
import { grepSelection } from "./file-selection.js";
import { compilePatternSet, type Dialect, literalNeedle, PatternError } from "./regex.js";
import { type SearchRequest, type SearchRoot, search } from "./search.js";
import { onlyMatchingFor, quietly } from "./search-output.js";
import { searchStream } from "./search-stream.js";
import { operandRuns, type SearchSegment, sequenceSearches } from "./sequence.js";

const SPEC = {
  boolean: new Set([
    "-o",
    "--only-matching",
    "-q",
    "--quiet",
    "--silent",
    "-r",
    "-R",
    "-i",
    "-n",
    "-l",
    "-L",
    "-v",
    "-E",
    "-F",
    "-c",
    "-w",
    "-x",
    "-h",
    "-H",
    "-s",
    "--recursive",
    "--ignore-case",
    "--line-number",
    "--files-with-matches",
    "--files-without-match",
    "--invert-match",
    "--extended-regexp",
    "--fixed-strings",
    "--count",
    "--word-regexp",
    "--line-regexp",
    "--no-filename",
    "--with-filename",
  ]),
  valued: new Set([
    "-A",
    "-B",
    "-C",
    "-e",
    "-f",
    "-m",
    "--include",
    "--exclude",
    "--regexp",
    "--file",
  ]),
};

export const grep: Command = (context) => grepAs(context, "bre");
export const egrep: Command = (context) => grepAs(context, "ere");
export const fgrep: Command = (context) => grepAs(context, "fixed");

async function grepAs(context: CommandContext, initial: Dialect): Promise<CommandResult> {
  try {
    const parsed = parseFlags(context.argv, SPEC);

    let recursive = false;
    let followLinks = false;
    let ignoreCase = false;
    let lineNumbers = false;
    let invert = false;
    let dialect: Dialect = initial;
    let mode: SearchRequest["mode"] = "content";
    let wholeWord = false;
    let wholeLine = false;
    let withFilename: boolean | null = null;
    let onlyMatching = false;
    let quiet = false;
    /** `-s`: an unreadable path stops being a diagnostic, but still fails. */
    let suppressErrors = false;
    let before = 0;
    let after = 0;
    const include: string[] = [];
    const exclude: string[] = [];
    const patterns: string[] = [];
    /** `-e` and `-f` both name the patterns, even when `-f` reads none. */
    let patternsGiven = false;

    for (const flag of parsed.flags) {
      switch (flag.name) {
        case "-R":
          followLinks = true;
          recursive = true;
          break;
        case "-r":
        case "--recursive":
          recursive = true;
          break;
        case "-i":
        case "--ignore-case":
          ignoreCase = true;
          break;
        case "-n":
        case "--line-number":
          lineNumbers = true;
          break;
        case "-l":
        case "--files-with-matches":
          mode = "files";
          break;
        case "-L":
        case "--files-without-match":
          mode = "files-without-match";
          break;
        case "-v":
        case "--invert-match":
          invert = true;
          break;
        case "-E":
        case "--extended-regexp":
          dialect = "ere";
          break;
        case "-F":
        case "--fixed-strings":
          dialect = "fixed";
          break;
        case "-c":
        case "--count":
          mode = "count";
          break;
        case "-w":
        case "--word-regexp":
          wholeWord = true;
          break;
        case "-x":
        case "--line-regexp":
          wholeLine = true;
          break;
        case "-h":
        case "--no-filename":
          withFilename = false;
          break;
        case "-H":
        case "--with-filename":
          withFilename = true;
          break;
        case "-s":
          suppressErrors = true;
          break;
        case "-o":
        case "--only-matching":
          onlyMatching = true;
          break;
        case "-q":
        case "--quiet":
        case "--silent":
          quiet = true;
          break;
        case "-A":
          after = count(flag.value ?? "", "-A");
          break;
        case "-B":
          before = count(flag.value ?? "", "-B");
          break;
        case "-C": {
          const both = count(flag.value ?? "", "-C");
          before = both;
          after = both;
          break;
        }
        case "-e":
        case "--regexp":
          patternsGiven = true;
          if (flag.value !== null) patterns.push(flag.value);
          break;
        case "-f":
        case "--file": {
          patternsGiven = true;
          const read = await patternFile(context, flag.value ?? "");
          if (read.kind === "error") return fail(context, read.message, 2);
          patterns.push(...read.patterns);
          break;
        }
        case "--include":
          if (flag.value !== null) include.push(flag.value);
          break;
        case "--exclude":
          if (flag.value !== null) exclude.push(flag.value);
          break;
        case "-m":
          throw new UsageError("-m is not supported; pipe through `head` instead");
        default:
          throw new UsageError(`unrecognized option '${flag.name}'`);
      }
    }

    let operands = parsed.operands;
    if (!patternsGiven) {
      const [first, ...rest] = operands;
      if (first === undefined) throw new UsageError("usage: grep [OPTION]... PATTERN [FILE]...");
      patterns.push(first);
      operands = rest;
    }
    // GNU grep reads each line of a pattern as a pattern of its own; a trailing
    // newline adds the empty pattern, which selects every line.
    patterns.splice(0, patterns.length, ...patterns.flatMap((pattern) => pattern.split("\n")));

    const roots: SearchRoot[] = operands.map((operand) => ({
      path: resolve(context, operand),
      operand,
    }));
    // GNU grep with no pattern at all (an empty `-f` file) selects nothing
    // and reads nothing; `-v` then selects every line.
    if (patterns.length === 0 && !invert && mode !== "files-without-match") {
      return { stdout: empty(), status: () => 1, truncated: () => false };
    }
    const compiled =
      patterns.length === 0
        ? NEVER
        : compilePatternSet(patterns, { dialect, ignoreCase, wholeWord, wholeLine });
    // The SQL content predicate only answers a case-sensitive, positive
    // substring search: `instr` has no case folding and cannot prove the
    // absence an inverted search asks about.
    const onlyPattern = patterns.length === 1 ? patterns[0] : undefined;
    const needle =
      ignoreCase || invert || onlyPattern === undefined
        ? null
        : literalNeedle(onlyPattern, dialect);
    const literal = needle === null ? null : new TextEncoder().encode(needle);
    // `-q` only needs to know that one line was selected.
    const searchMode: SearchRequest["mode"] = quiet ? "files" : mode;
    const shared = {
      invert,
      mode: searchMode,
      lineNumbers,
      before,
      after,
      onlyMatching: onlyMatching ? onlyMatchingFor(compiled, "grep") : null,
      // GNU prints `path:0` for every file it searched.
      zeroCounts: true,
    };

    // `-r` with no file searches the working directory, as GNU grep does even
    // when stdin is a pipe. Otherwise a pipe stage searches its input, not the
    // filesystem — R3. No path is resolved and no query is issued.
    if (operands.length === 0 && recursive) {
      roots.push({ path: here(context), operand: "" });
    } else if (operands.length === 0) {
      if (context.stdin === null) {
        return fail(context, "no input; give a file or pipe something in", 2);
      }
      const piped = searchStream(
        context.stdin,
        {
          ...shared,
          pattern: compiled,
          withFilename: withFilename ?? false,
          name: null,
          decoding: null,
        },
        context.fs.retained,
      );
      return quiet ? quietly(piped.stdout, piped.status, piped.matched) : piped;
    }

    const fileSearch = (searched: SearchRoot[], named: boolean | null): SearchRequest => ({
      ...shared,
      pattern: compiled,
      literal,
      roots: searched,
      recursive,
      followLinks,
      files: grepSelection(include, exclude),
      literalDecides: !wholeWord && !wholeLine,
      reportsNothingSearched: false,
      withFilename: named,
      walkedBinaries: "report",
      // GNU grep keeps a byte order mark as content.
      decodesBom: false,
      warn: (message: string) => {
        if (!suppressErrors) context.warn(message);
      },
      // GNU grep 3.x reports a binary file on *stderr*, which is the right
      // stream for it: the line is a notice about the data, not the data.
      reportBinary: (path: string) => {
        context.warn(`${path}: binary file matches`);
        return null;
      },
    });

    // `-` reads stdin in its place among the files, labelled "(standard input)".
    if (operands.includes("-")) {
      // With nothing piped in, `-` is an empty input, as /dev/null would be.
      const stdin = context.stdin ?? empty();
      const named = withFilename ?? operands.length > 1;
      const sequence = sequenceSearches(
        operandRuns(operands).map(([start, end]) => (): SearchSegment => {
          if (operands[start] === "-") {
            const piped = searchStream(
              stdin,
              { ...shared, pattern: compiled, withFilename: named, name: null, decoding: null },
              context.fs.retained,
            );
            return { stream: piped.stdout, status: piped.status, matched: piped.matched };
          }
          return search(context.fs, fileSearch(roots.slice(start, end), named));
        }),
      );
      if (quiet) return quietly(sequence.stream, sequence.status, sequence.matched);
      return { stdout: sequence.stream, status: sequence.status, truncated: () => false };
    }

    const outcome = search(context.fs, fileSearch(roots, withFilename));
    if (quiet) return quietly(outcome.stream, outcome.status, outcome.matched);
    return { stdout: outcome.stream, status: outcome.status, truncated: () => false };
  } catch (error) {
    if (error instanceof UsageError || error instanceof PatternError) {
      return fail(context, error.message, 2);
    }
    throw error;
  }
}

const NEVER = /(?!)/gu;

/** `-f FILE`: one pattern per line, no pattern for a final newline; `-` is stdin. */
async function patternFile(
  context: CommandContext,
  name: string,
): Promise<{ kind: "read"; patterns: string[] } | { kind: "error"; message: string }> {
  let text: string;
  if (name === "-") {
    if (context.stdin === null) return { kind: "read", patterns: [] };
    const held = await drainBounded(context.stdin, context.fs.retained, "grep -f input");
    try {
      text = decode(held.bytes);
    } finally {
      held.release();
    }
  } else {
    const path = resolve(context, name);
    const stat = context.fs.statTarget(path);
    if (stat === null) return { kind: "error", message: `${name}: No such file or directory` };
    if (stat.type !== "file") return { kind: "error", message: `${name}: Is a directory` };
    const release = context.fs.retained.retain(stat.size, "grep -f file");
    try {
      text = decode(context.fs.readFile(path));
    } finally {
      release();
    }
  }
  if (text === "") return { kind: "read", patterns: [] };
  return { kind: "read", patterns: (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n") };
}
