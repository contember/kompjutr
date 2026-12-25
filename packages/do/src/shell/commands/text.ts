// `pwd`, `cd`, `true`, `:`, `false`, `which`, `type`, `command`, `sort`, `uniq`.

import { normalize } from "../../fs/path.js";
import { type ByteStream, concat, drainBounded, encode, lines } from "../exec/bytes.js";
import {
  type Command,
  type CommandContext,
  type CommandResult,
  fail,
  result,
} from "../exec/context.js";
import { strerror } from "../exec/errno.js";
import { resolve, resolveName, resolveOutput, WorkingDirectory } from "../exec/files/directory.js";
import { isFilesystemError } from "../exec/redirections.js";
import { whyNoDirectory } from "./files/operands.js";
import { count, parseFlags } from "./flags.js";
import { isKnown } from "./lookup/known.js";
import { command, type } from "./lookup/type.js";
import { sort } from "./sort/sort.js";

export { registerKnownCommands } from "./lookup/known.js";
export { sort };

const NEWLINE_BYTES = Uint8Array.of(0x0a);
const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });

/** One char per byte, so string offsets are byte offsets. */
function byteString(bytes: Uint8Array): string {
  let text = "";
  for (let start = 0; start < bytes.length; start += 8192) {
    text += String.fromCharCode(...bytes.subarray(start, start + 8192));
  }
  return text;
}

/** The first `count` UTF-8 characters of a byte string; all of it when it is not UTF-8. */
function firstCharacters(text: string, count: number): string {
  const bytes = Uint8Array.from(text, (char) => char.charCodeAt(0));
  try {
    STRICT_UTF8.decode(bytes);
  } catch {
    return text;
  }
  let seen = 0;
  for (let index = 0; index < text.length; index++) {
    // A byte that is not a continuation byte starts a character.
    if ((text.charCodeAt(index) & 0xc0) !== 0x80 && seen++ === count) return text.slice(0, index);
  }
  return text;
}

function* nothing(): ByteStream {
  // Nothing.
}

function* one(bytes: Uint8Array): ByteStream {
  if (bytes.length > 0) yield bytes;
}

export const pwd: Command = (context) => result(one(encode(`${context.cwd}\n`)));

/**
 * `cd` is the reason the session owns a working directory: 60 % of the
 * corpus's lines carry a `cd X &&` prefix purely because the previous call's
 * directory did not survive. It validates before it persists — a session
 * must never hold a `cwd` that is not there.
 */
export const cd: Command = (context) => {
  const operand = context.argv[0];
  if (operand === undefined) return fail(context, "no target directory", 2);
  if (context.argv.length > 1) return fail(context, "too many arguments", 2);
  // `cd -` goes to `$OLDPWD` and prints where it landed, as Bash does.
  const back = operand === "-";
  const target = back ? context.oldpwd : operand;
  if (target === undefined) return fail(context, "OLDPWD not set");

  // As in Bash, `cd ..` goes up in `$PWD`, not from the directory a link led to.
  const typed = target.startsWith("/") ? target : `${context.cwd}/${target}`;
  let logical = normalize(typed);
  let found = leavesDirectories(context, typed) ? context.fs.directory(logical) : null;
  if (found === null) {
    // `$PWD` may lead elsewhere by now, or nowhere; the directory itself still counts.
    const path = resolveName(context, target);
    found = context.fs.directory(path);
    if (found === null) {
      // A process may stay in a directory that was removed.
      if (/^\.(?:\/+\.)*\/*$/.test(target)) return result(nothing());
      return fail(context, `${target}: ${whyNoDirectory(context, target)}`);
    }
    logical = found.path;
  }

  context.chdir(WorkingDirectory.at(logical, found, context.fs));
  return result(back ? one(encode(`${logical}\n`)) : nothing());
};

/** Whether every `..` of a path is behind a directory. Bash reads the path as text only then. */
function leavesDirectories(context: CommandContext, path: string): boolean {
  const { fs, directory } = context;
  for (const step of path.matchAll(/\/\.\.(?=\/|$)/g)) {
    const before = normalize(path.slice(0, step.index));
    if (before === "/" || before === directory.path(fs)) continue;
    if (fs.directory(before) === null) return false;
  }
  return true;
}

export const yes: Command = () => result(nothing(), 0);
export const no: Command = () => result(nothing(), 1);

export const which: Command = (context) => {
  let status = 0;
  const stream = (function* (): ByteStream {
    for (const name of context.argv) {
      if (isKnown(name)) yield encode(`/usr/bin/${name}\n`);
      else status = 1;
    }
  })();
  return { stdout: stream, status: () => status, truncated: () => false };
};

export const uniq: Command = (context) => {
  const parsed = parseFlags(context.argv, {
    boolean: new Set(["-c", "-d", "-u", "-i", "--count", "--ignore-case"]),
    valued: new Set(["-f", "-s", "-w", "--skip-fields", "--skip-chars", "--check-chars"]),
  });
  let withCount = false;
  let onlyRepeated = false;
  let onlyUnique = false;
  let ignoreCase = false;
  let skipFields = 0;
  let skipChars = 0;
  let checkChars: number | null = null;
  for (const flag of parsed.flags) {
    if (flag.name === "-c" || flag.name === "--count") withCount = true;
    else if (flag.name === "-d") onlyRepeated = true;
    else if (flag.name === "-u") onlyUnique = true;
    else if (flag.name === "-i" || flag.name === "--ignore-case") ignoreCase = true;
    else if (flag.name === "-f" || flag.name === "--skip-fields")
      skipFields = count(flag.value ?? "", "-f");
    else if (flag.name === "-s" || flag.name === "--skip-chars")
      skipChars = count(flag.value ?? "", "-s");
    else checkChars = count(flag.value ?? "", "-w");
  }
  if (parsed.operands.length > 2) {
    context.diagnostic(
      encode(
        `error: unexpected value '${parsed.operands[2] ?? ""}' for '[files]...' found; no more were expected\n\nUsage: uniq [OPTION]... [INPUT [OUTPUT]]\n\nFor more information, try '--help'.\n`,
      ),
    );
    return result(nothing(), 1);
  }
  const [input, output = "-"] = parsed.operands;
  // The part of a line uniq compares, as uutils 0.2.2 cuts it: `-f` fields
  // (blanks, then non-blanks) and `-s` bytes skipped, then at most `-w` UTF-8
  // characters kept (all of an invalid line). `-i` folds ASCII only.
  const keyOf = (line: Uint8Array): string => {
    let rest = byteString(line);
    for (let field = 0; field < skipFields; field++) rest = rest.replace(/^[ \t]*[^ \t]*/, "");
    rest = rest.slice(skipChars);
    if (checkChars !== null) rest = firstCharacters(rest, checkChars);
    return ignoreCase ? rest.replace(/[A-Z]/g, (letter) => letter.toLowerCase()) : rest;
  };

  if (input !== undefined && input !== "-") {
    const path = resolve(context, input);
    if (context.fs.statTarget(path) === null) {
      return fail(context, `Could not open ${input}: No such file or directory`);
    }
    // uutils truncates OUTPUT before reading INPUT, so naming one file twice
    // empties it; that loss is refused rather than reproduced.
    if (output !== "-" && resolveName(context, output) === path) {
      return fail(context, `OUTPUT '${output}' is the INPUT; refusing to empty it`);
    }
  }
  const source = sourceFor(context, input === undefined ? [] : [input]);
  if (source === null) return result(nothing());

  const stream = (async function* (): ByteStream {
    let previous: Uint8Array | null = null;
    let previousKey: string | null = null;
    let releasePrevious: (() => void) | null = null;
    let run = 0;
    const flush = function* (): ByteStream {
      if (previous === null) return;
      if (onlyRepeated && run < 2) return;
      if (onlyUnique && run > 1) return;
      if (withCount) yield encode(`${String(run).padStart(7)} `);
      yield concat([previous, NEWLINE_BYTES]);
    };
    try {
      for await (const text of lines(source, context.fs.retained)) {
        const release = context.fs.retained.retain(text.length * 3, "uniq line");
        const value = text.slice();
        const key = keyOf(value);
        if (key === previousKey) {
          release();
          run++;
          continue;
        }
        yield* flush();
        releasePrevious?.();
        previous = value;
        previousKey = key;
        releasePrevious = release;
        run = 1;
      }
      yield* flush();
    } finally {
      releasePrevious?.();
    }
  })();
  return output === "-" ? result(stream) : publishTo(context, output, stream);
};

/** uniq's OUTPUT operand: the whole output, written once the input ends. */
async function publishTo(
  context: Parameters<Command>[0],
  output: string,
  stream: ByteStream,
): Promise<CommandResult> {
  const held = await drainBounded(stream, context.fs.retained, "uniq output");
  try {
    context.fs.writeFileStream(resolveOutput(context, output), [held.bytes]);
    return result(nothing());
  } catch (error) {
    if (!isFilesystemError(error)) throw error;
    return fail(context, `Could not open ${output}: ${strerror(error)}`);
  } finally {
    held.release();
  }
}

function sourceFor(
  context: Parameters<Command>[0],
  operands: readonly string[],
): ByteStream | null {
  if (operands.length === 0) return context.stdin;
  return (async function* (): ByteStream {
    for (const operand of operands) {
      if (operand === "-") {
        if (context.stdin !== null) yield* context.stdin;
        continue;
      }
      const path = resolve(context, operand);
      const stat = context.fs.statTarget(path);
      if (stat === null) {
        context.warn(`${operand}: No such file or directory`);
        continue;
      }
      if (stat.type !== "file") {
        yield context.fs.readFile(path);
        continue;
      }
      const chunkSize = context.fs.readBudget;
      for (let offset = 0; offset < stat.size; offset += chunkSize) {
        const length = Math.min(chunkSize, stat.size - offset);
        const release = context.fs.retained.retain(length, "text file input");
        try {
          yield context.fs.readRange(path, offset, length);
        } finally {
          release();
        }
      }
    }
  })();
}

export const textCommands: ReadonlyMap<string, Command> = new Map([
  ["pwd", pwd],
  ["cd", cd],
  ["true", yes],
  [":", yes],
  ["false", no],
  ["which", which],
  ["type", type],
  ["command", command],
  ["sort", sort],
  ["uniq", uniq],
]);
