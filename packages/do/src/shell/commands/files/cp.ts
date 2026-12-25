// `cp`: files, and directories with `-r`. A subtree goes over in pages, not file by file.

import { hasErrorCode } from "../../../fs/errors.js";
import { dirname } from "../../../fs/path.js";
import type { CopyEntry, Stat } from "../../../fs/types.js";
import type { ByteStream } from "../../exec/bytes.js";
import { type Command, type CommandContext, fail, result } from "../../exec/context.js";
import { strerror } from "../../exec/errno.js";
import { isFilesystemError } from "../../exec/redirections.js";
import { parseFlags, UsageError } from "../flags.js";
import { quote } from "../links/output.js";
import { NO_SUCH_FILE, NOT_A_DIRECTORY, openForRead } from "../operand.js";
import { openInode } from "./mv.js";
import {
  type Destination,
  destinationOf,
  lastName,
  leafOf,
  lookAt,
  pathIn,
  shownIn,
  whyNoDirectory,
} from "./operands.js";

function* nothing(): ByteStream {
  // Silent on success.
}

export const cp: Command = (context) => {
  try {
    const parsed = parseFlags(context.argv, {
      boolean: new Set(["-r", "-R", "--recursive"]),
      valued: new Set(),
    });
    const typed = parsed.operands[parsed.operands.length - 1];
    const sources = parsed.operands.slice(0, -1);
    if (typed === undefined || sources.length === 0) {
      return fail(context, "usage: cp [-r] SOURCE... DEST", 2);
    }
    const to = destinationOf(context, typed);
    if (to.kind === "unusable") return fail(context, `cannot stat ${quote(typed)}: ${to.reason}`);
    if (sources.length > 1 && to.kind !== "directory") {
      return fail(context, `target ${quote(typed)}: ${whyNoDirectory(context, typed)}`);
    }

    // As GNU cp: a source that cannot be copied is reported and skipped, the
    // rest are copied, and the exit status is 1.
    const copy = new Copy(context, to, typed, parsed.flags.length > 0);
    for (const source of sources) {
      const failure = copy.source(source);
      if (failure !== null) copy.complain(failure);
    }
    return result(nothing(), copy.status);
  } catch (error) {
    if (error instanceof UsageError) return fail(context, error.message, 2);
    throw error;
  }
};

class Copy {
  status = 0;
  /** Inodes this command copied into the directory, by the name each got there. */
  readonly #created = new Map<string, number>();
  /** Where each source directory went, by its inode. GNU cp copies none of them twice. */
  readonly #copied = new Map<number, { readonly target: string; readonly shown: string }>();

  constructor(
    private readonly context: CommandContext,
    private readonly to: Destination,
    private readonly typed: string,
    private readonly recursive: boolean,
  ) {}

  complain(message: string): void {
    this.context.warn(message);
    this.status = 1;
  }

  /** The message when the source was not copied. */
  source(operand: string): string | null {
    const { context } = this;
    const to = this.to;
    const found = lookAt(context, operand);
    if (found.reason !== null) return `cannot stat ${quote(operand)}: ${found.reason}`;
    let { path, stat } = found;
    const leaf = leafOf(path);
    if (found.throughLink) path = context.fs.realpath(path);
    else if (stat.type === "symlink" && !this.recursive) {
      const opened = openForRead(context.fs, path);
      if (opened.kind === "unreadable") return `cannot stat ${quote(operand)}: ${opened.reason}`;
      path = context.fs.realpath(path);
      stat = context.fs.stat(path) ?? stat;
    }
    if (stat.type === "dir" && !this.recursive) {
      return `-r not specified; omitting directory ${quote(operand)}`;
    }

    // `d/.` copies what `d` holds into the destination itself.
    const isContent = to.kind === "directory" && found.ending === "dots";
    const shown = shownIn(to, this.typed, isContent ? "." : lastName(operand));
    const unmade = this.#cannotMake(operand, stat, shown);
    if (unmade !== null) return unmade;
    const target = pathIn(context, to, isContent ? null : leaf);

    if (to.kind === "directory" && !isContent) {
      const before = this.#created.get(leaf);
      if (before === stat.ino && stat.type !== "dir") {
        context.warn(`warning: source file ${quote(operand)} specified more than once`);
        return null;
      }
      if (before !== undefined && stat.type !== "dir") {
        return `will not overwrite just-created ${quote(shown)} with ${quote(operand)}`;
      }
    }
    if (stat.type === "symlink") {
      const inode = openInode(context, path);
      if (inode !== null && context.fs.stat(target)?.ino === inode) {
        return `${quote(operand)} and ${quote(shown)} are the same file`;
      }
    }
    if (stat.type === "dir") {
      if (this.#isCopied(stat.ino, target, operand, shown)) return null;
      this.#copied.set(stat.ino, { target, shown });
    }
    try {
      const name = (destination: string): string => `${shown}${destination.slice(target.length)}`;
      this.#entries([{ source: path, destination: target }], name);
      if (stat.type === "dir") this.#subtree(path, target, operand, name);
    } catch (error) {
      if (!isFilesystemError(error)) throw error;
      return cannotCopy(error, operand, stat, shown);
    }
    if (to.kind === "directory" && !isContent) this.#created.set(leaf, stat.ino);
    return null;
  }

  #entries(entries: readonly CopyEntry[], name: (destination: string) => string): void {
    const { fs } = this.context;
    let remaining = entries;
    while (remaining.length > 0) {
      let copied: number;
      try {
        copied = fs.copyFiles(remaining, { budget: fs.readBudget, inPlace: true }).copied;
      } catch (error) {
        if (!hasErrorCode(error, "ELOOP")) throw error;
        // A link stands where a file goes. Only that one takes calls of its own.
        copied = Math.min(remaining.length, 1_000);
        for (const entry of remaining.slice(0, copied)) this.#throughLink(entry, name);
      }
      if (copied === 0) throw new Error("copyFiles made no progress");
      remaining = remaining.slice(copied);
    }
  }

  /** As open(2) for writing: the file a link leads to is written, the link stays. */
  #throughLink(entry: CopyEntry, name: (destination: string) => string): void {
    const { fs } = this.context;
    try {
      fs.copyFiles([entry], { inPlace: true });
    } catch (error) {
      if (!hasErrorCode(error, "ELOOP")) throw error;
      const destination = fs.realpath(entry.destination);
      if (fs.stat(destination) === null) {
        const shown = quote(name(entry.destination));
        this.complain(`not writing through dangling symlink ${shown}`);
        return;
      }
      fs.copyFiles([{ source: entry.source, destination }], { inPlace: true });
    }
  }

  /** Whether an earlier operand was this directory, which is reported and not copied again. */
  #isCopied(inode: number, target: string, operand: string, shown: string): boolean {
    const earlier = this.#copied.get(inode);
    if (earlier === undefined) return false;
    if (earlier.target === target) {
      const again = `source directory ${quote(operand)} specified more than once`;
      this.context.warn(`warning: ${again}`);
    } else {
      const there = quote(earlier.shown);
      this.complain(`will not create hard link ${quote(shown)} to directory ${there}`);
    }
    return true;
  }

  #subtree(
    source: string,
    target: string,
    operand: string,
    name: (destination: string) => string,
  ): void {
    const { fs } = this.context;
    const skipped: string[] = [];
    let after: string | undefined;
    let root: string | undefined;
    for (;;) {
      const page = fs.scan(
        source,
        after === undefined ? { limit: 1_000 } : { after, limit: 1_000 },
      );
      const first = page[0];
      if (first === undefined) return;
      // The scan names entries by their real path, which differs below a linked directory.
      root ??= first.path.startsWith(`${source}/`) ? source : fs.realpath(source);
      const above = root === "/" ? 0 : root.length;

      const entries: CopyEntry[] = [];
      for (const entry of page) {
        if (skipped.some((directory) => entry.path.startsWith(directory))) continue;
        const destination = `${target}${entry.path.slice(above)}`;
        if (
          entry.type === "dir" &&
          this.#isCopied(entry.ino, destination, operand, name(destination))
        ) {
          skipped.push(`${entry.path}/`);
        } else entries.push({ source: entry.path, destination });
      }
      this.#entries(entries, name);

      if (page.length < 1_000) return;
      after = page[page.length - 1]?.path;
      if (after === undefined) return;
    }
  }

  /** Why no such name can be made. The copy never creates the directory it lands in. */
  #cannotMake(operand: string, stat: Stat, shown: string): string | null {
    const { context } = this;
    const to = this.to;
    if (to.kind === "directory") return null;
    const kind = stat.type === "dir" ? "directory" : "regular file";
    if (to.kind !== "name") return `cannot create ${kind} ${quote(shown)}: ${to.reason}`;
    if (to.onlyDirectory && stat.type !== "dir") {
      return `cannot create ${kind} ${quote(shown)}: ${NOT_A_DIRECTORY}`;
    }
    const parent = openForRead(context.fs, dirname(to.path));
    if (parent.kind === "directory") return null;
    const reason =
      parent.kind === "unreadable" && parent.reason === NO_SUCH_FILE
        ? "No such file or directory (os error 2)"
        : "Not a directory (os error 20)";
    return `${quote(operand)} -> ${quote(shown)}: ${reason}`;
  }
}

function cannotCopy(
  error: Error & { readonly code: string },
  operand: string,
  stat: Stat,
  shown: string,
): string {
  if (stat.type === "dir") {
    if (error.code === "EINVAL") {
      return `cannot copy a directory, ${quote(operand)}, into itself, ${quote(shown)}`;
    }
    if (error.code === "EEXIST" || error.code === "ENOTDIR") {
      return `cannot overwrite non-directory ${quote(shown)} with directory ${quote(operand)}`;
    }
  }
  if (error.code === "EINVAL") return `${quote(operand)} and ${quote(shown)} are the same file`;
  if (error.code === "EISDIR") {
    return `cannot overwrite directory ${quote(shown)} with non-directory ${quote(operand)}`;
  }
  return `cannot create regular file ${quote(shown)}: ${strerror(error)}`;
}
