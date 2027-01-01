// `sed` over stdin or files as one stream, or with `-i` over each file in
// place. Lines are decoded one at a time; `$` needs one line of lookahead.
// A line that is not valid UTF-8 is edited byte by byte (`byte-text.ts`).
// `-i` holds a file's output against the retained budget and publishes it
// once, so a failed script leaves the file unchanged.

import type { Stat } from "../../../fs/types.js";
import { type ByteStream, concat, empty, encode, NEWLINE } from "../../exec/bytes.js";
import {
  type Command,
  type CommandContext,
  type RetainedBudget,
  result,
} from "../../exec/context.js";
import { asksForDirectory, resolveName } from "../../exec/files/directory.js";
import { isShared, replaceFile } from "../../exec/files/replace.js";
import { isFilesystemError } from "../../exec/redirections.js";
import { parseFlags, UsageError } from "../flags.js";
import { IS_A_DIRECTORY, NOT_A_DIRECTORY, openForRead } from "../operand.js";
import { streamFile } from "../read.js";
import { bytesToText, decodeExact, textToBytes } from "./byte-text.js";
import {
  type Address,
  parseScripts,
  type SedCommand,
  type SedPattern,
  SedScriptError,
} from "./script.js";

interface Line {
  readonly text: string;
  /** Whether the line is not valid UTF-8, and `text` has a character for each byte. */
  readonly binary: boolean;
  readonly terminated: boolean;
}

interface Record extends Line {
  readonly last: boolean;
}

export const sed: Command = async (context) => {
  const parsed = parseFlags(context.argv, {
    boolean: new Set(["-n", "--quiet", "--silent", "-E", "-r", "--regexp-extended", "-i"]),
    valued: new Set(["-e", "--expression"]),
  });
  const names = new Set(parsed.flags.map((flag) => flag.name));
  const quiet = names.has("-n") || names.has("--quiet") || names.has("--silent");
  const extended = names.has("-E") || names.has("-r") || names.has("--regexp-extended");
  const inPlace = names.has("-i");
  const scripts = parsed.flags.flatMap((flag) => (flag.value === null ? [] : [flag.value]));
  const operands = [...parsed.operands];
  if (scripts.length === 0) {
    const script = operands.shift();
    if (script === undefined) throw new UsageError("no script specified");
    scripts.push(script);
  }

  let commands: SedCommand[];
  try {
    commands = parseScripts(scripts, extended);
  } catch (error) {
    if (!(error instanceof SedScriptError)) throw error;
    context.warn(error.message);
    return { stdout: empty(), status: () => 1, truncated: () => false };
  }

  let status = 0;
  const readable = (operand: string): ByteStream | null => {
    if (operand === "-" && !inPlace) return context.stdin ?? empty();
    const path = resolveName(context, operand);
    const opened = openForRead(context.fs, path);
    let reason = IS_A_DIRECTORY;
    if (opened.kind === "unreadable") reason = opened.reason;
    else if (opened.kind === "file") {
      // Checked before `-i` writes: `link/` must not replace the link.
      if (!asksForDirectory(operand)) return streamFile(context, path, opened.size, "sed input");
      reason = NOT_A_DIRECTORY;
    }
    context.warn(`can't read ${operand}: ${reason}`);
    status = 2;
    return null;
  };

  if (inPlace) {
    if (operands.length === 0) throw new UsageError("no input files");
    for (const operand of operands) {
      const path = resolveName(context, operand);
      const entry = entryAt(context, path);
      // GNU sed gives up here, and leaves the files behind the directory as they are.
      if (leadsToDirectory(context, path, entry)) {
        context.warn(`couldn't edit ${operand}: not a regular file`);
        return result(empty(), 4);
      }
      const source =
        entry?.type === "file" && !asksForDirectory(operand)
          ? streamFile(context, path, entry.size, "sed input")
          : readable(operand);
      if (source === null) continue;
      const run = new Run(commands, quiet, context);
      const held: Uint8Array[] = [];
      const releases: Array<() => void> = [];
      try {
        for await (const chunk of run.execute(records([source], context.fs.retained))) {
          releases.push(context.fs.retained.retain(chunk.length, "sed -i output"));
          held.push(chunk);
        }
        if (run.failed) return result(empty(), 1);
        // GNU sed puts a new file in place, which leaves hard links and a link's target alone.
        if (isShared(entry)) {
          replaceFile(context.fs, path, held, context.fs.statTarget(path)?.mode ?? null);
        } else context.fs.writeFileStream(path, held);
      } finally {
        for (const release of releases) release();
      }
      if (run.quitStatus !== null) return result(empty(), run.quitStatus);
    }
    return result(empty(), status);
  }

  const run = new Run(commands, quiet, context);
  const stdin = context.stdin;
  // Opened one at a time, in order, so a missing file is reported where it falls.
  const inputs = (function* (): Generator<ByteStream, void, undefined> {
    if (operands.length === 0) {
      if (stdin !== null) yield stdin;
      return;
    }
    for (const operand of operands) {
      const source = readable(operand);
      if (source !== null) yield source;
    }
  })();
  const stream =
    operands.length === 0 && stdin === null
      ? empty()
      : run.execute(records(inputs, context.fs.retained));
  return {
    stdout: stream,
    status: () => (run.failed ? 1 : (run.quitStatus ?? status)),
    truncated: () => false,
  };
};

/** What the path itself is; `readable` words the failure of one that does not resolve. */
function entryAt(context: CommandContext, path: string): Stat | null {
  try {
    return context.fs.stat(path);
  } catch (error) {
    if (!isFilesystemError(error)) throw error;
    return null;
  }
}

function leadsToDirectory(context: CommandContext, path: string, entry: Stat | null): boolean {
  if (entry?.type !== "symlink") return entry?.type === "dir";
  return openForRead(context.fs, path).kind === "directory";
}

interface Cycle {
  readonly number: number;
  readonly last: boolean;
  /** Whether the input line had a newline; the pattern space is written the same way. */
  readonly terminated: boolean;
  readonly binary: boolean;
  pattern: string;
  printed: boolean;
  readonly appended: string[];
}

type Outcome = "next" | "end" | "quit";

interface RangeState {
  active: boolean;
  /** A numeric end line, when the end address fixes one at the start. */
  endLine: number | null;
  /** A range that starts at a line number runs at most once. */
  closed: boolean;
}

class Run {
  quitStatus: number | null = null;
  /** Whether a pattern that compiles for text did not for a line of bytes. */
  failed = false;
  readonly #ranges = new Map<SedCommand, RangeState>();
  // A last line without a newline is written without one; any later output
  // supplies it first, as GNU sed does.
  #owed = false;

  constructor(
    private readonly commands: readonly SedCommand[],
    private readonly quiet: boolean,
    private readonly context: CommandContext,
  ) {}

  async *execute(input: AsyncGenerator<Record, void, undefined>): ByteStream {
    let number = 0;
    for await (const record of input) {
      number++;
      const release = this.context.fs.retained.retain(record.text.length * 2, "sed pattern space");
      try {
        const cycle: Cycle = {
          number,
          last: record.last,
          terminated: record.terminated,
          binary: record.binary,
          pattern: record.text,
          printed: !this.quiet,
          appended: [],
        };
        const outcome = yield* this.#apply(this.commands, cycle);
        if (cycle.printed) yield this.#writePattern(cycle);
        for (const text of cycle.appended) yield this.#write(text, true);
        if (outcome === "quit") return;
      } catch (error) {
        if (!(error instanceof SedScriptError)) throw error;
        this.context.warn(error.message);
        this.failed = true;
        return;
      } finally {
        release();
      }
    }
  }

  *#apply(
    commands: readonly SedCommand[],
    cycle: Cycle,
  ): Generator<Uint8Array, Outcome, undefined> {
    for (const command of commands) {
      if (this.#selects(command, cycle) === command.negated) continue;
      const action = command.action;
      switch (action.kind) {
        case "s": {
          const replaced = substitute(cycle, action);
          if (replaced === null) break;
          cycle.pattern = replaced;
          if (action.print) yield this.#writePattern(cycle);
          break;
        }
        case "p":
          yield this.#writePattern(cycle);
          break;
        case "=":
          yield this.#write(String(cycle.number), true);
          break;
        case "i":
          if (action.text !== null) yield this.#write(action.text, true);
          break;
        case "a":
          if (action.text !== null) cycle.appended.push(action.text);
          break;
        case "c": {
          // A range is replaced once, at its end.
          const ends = command.to === null || this.#ranges.get(command)?.active !== true;
          if (ends && action.text !== null) yield this.#write(action.text, true);
          cycle.printed = false;
          return "end";
        }
        case "d":
          cycle.printed = false;
          return "end";
        case "q":
          this.quitStatus = action.status;
          return "quit";
        case "block": {
          const outcome = yield* this.#apply(action.commands, cycle);
          if (outcome !== "next") return outcome;
          break;
        }
      }
    }
    return "next";
  }

  #writePattern({ pattern, binary, terminated }: Cycle): Uint8Array {
    return this.#write(pattern, terminated, binary ? textToBytes : encode);
  }

  #write(text: string, terminated: boolean, toBytes = encode): Uint8Array {
    const bytes = toBytes(`${this.#owed ? "\n" : ""}${text}${terminated ? "\n" : ""}`);
    this.#owed = !terminated;
    return bytes;
  }

  #selects(command: SedCommand, cycle: Cycle): boolean {
    const { from, to } = command;
    if (from === null) return true;
    if (to === null) return matches(from, cycle);
    let range = this.#ranges.get(command);
    if (range === undefined) {
      // `0,/re/` is open before the first line, so the end may match line 1.
      range = { active: from.kind === "line" && from.line === 0, endLine: null, closed: false };
      this.#ranges.set(command, range);
    }
    if (range.active) {
      // A numeric end an earlier `d` skipped closes the range on the first
      // line past it, and that line is not selected, whatever the start says.
      if (to.kind === "line" && cycle.number > to.line) {
        this.#close(range, from);
        return false;
      }
      const closes = range.endLine !== null ? cycle.number >= range.endLine : matches(to, cycle);
      if (closes) this.#close(range, from);
      return true;
    }
    if (range.closed) return false;
    // GNU sed starts a range whose start line never reached this command (an
    // earlier `d`) on the first line past it, unless a numeric end is passed too.
    const late = from.kind === "line" && cycle.number > from.line;
    if (late ? to.kind === "line" && cycle.number > to.line : !matches(from, cycle)) return false;
    if (to.kind === "line" || to.kind === "relative") {
      // A line end at or before the start closes the range at once.
      range.endLine = to.kind === "line" ? to.line : cycle.number + to.count;
      range.active = range.endLine > cycle.number;
    } else {
      range.endLine = null;
      range.active = !(to.kind === "last" && cycle.last);
    }
    if (!range.active) this.#close(range, from);
    return true;
  }

  #close(range: RangeState, from: Address): void {
    range.active = false;
    range.closed = from.kind === "line";
  }
}

function matches(address: Address, cycle: Cycle): boolean {
  switch (address.kind) {
    case "line":
      return cycle.number === address.line;
    case "relative":
      return false;
    case "last":
      return cycle.last;
    case "regex":
      return patternFor(address.pattern, cycle).test(cycle.pattern);
  }
}

function patternFor(pattern: SedPattern, cycle: Cycle): RegExp {
  return cycle.binary ? pattern.bytes() : pattern.text;
}

/** The pattern space after `s`, or null when nothing matched the chosen occurrences. */
function substitute(
  cycle: Cycle,
  action: Extract<SedCommand["action"], { readonly kind: "s" }>,
): string | null {
  const pattern = patternFor(action.pattern, cycle);
  const replacement = cycle.binary ? action.replacement.bytes : action.replacement.text;
  const regex = new RegExp(pattern.source, `${pattern.flags}g`);
  let seen = 0;
  let replaced = false;
  let end = -1;
  const result = cycle.pattern.replace(regex, (...args: unknown[]) => {
    const match = typeof args[0] === "string" ? args[0] : "";
    const at = Number(args.at(-2));
    // GNU sed takes no empty match right after another; lines of text do not follow it yet.
    if (cycle.binary && match === "" && at === end) return match;
    end = at + match.length;
    seen++;
    if (seen < action.occurrence || (seen > action.occurrence && !action.global)) return match;
    replaced = true;
    const groups = args.slice(0, -2);
    let out = "";
    for (const part of replacement) {
      if (part.kind === "text") out += part.value;
      else {
        const group = groups[part.index];
        if (typeof group === "string") out += group;
      }
    }
    return out;
  });
  return replaced ? result : null;
}

/**
 * Lines with their newline state and whether another line follows. Each input
 * ends its own last line, as GNU sed reads them: a file without a final
 * newline does not run into the next one.
 */
async function* records(
  sources: Iterable<ByteStream>,
  retained: RetainedBudget,
): AsyncGenerator<Record, void, undefined> {
  let pending: Line | null = null;
  let partial: Uint8Array[] = [];
  let partialRelease: Array<() => void> = [];
  const take = (tail: Uint8Array, terminated: boolean): Line => {
    const bytes = partial.length === 0 ? tail : concat([...partial, tail]);
    for (const release of partialRelease) release();
    partial = [];
    partialRelease = [];
    const text = decodeExact(bytes);
    return { text: text ?? bytesToText(bytes), binary: text === null, terminated };
  };
  for (const source of sources) {
    for await (const chunk of source) {
      let start = 0;
      for (let index = 0; index < chunk.length; index++) {
        if (chunk[index] !== NEWLINE) continue;
        const line = take(chunk.subarray(start, index), true);
        if (pending !== null) yield { ...pending, last: false };
        pending = line;
        start = index + 1;
      }
      if (start < chunk.length) {
        partialRelease.push(retained.retain(chunk.length - start, "sed partial line"));
        partial.push(chunk.slice(start));
      }
    }
    if (partial.length > 0) {
      if (pending !== null) yield { ...pending, last: false };
      pending = take(new Uint8Array(0), false);
    }
  }
  if (pending !== null) yield { ...pending, last: true };
}
