// `mv`: its sources one after another, each looked at when its turn comes.

import { dirname } from "../../../fs/path.js";
import type { Stat } from "../../../fs/types.js";
import type { ByteStream } from "../../exec/bytes.js";
import { type Command, type CommandContext, fail, result } from "../../exec/context.js";
import { strerror } from "../../exec/errno.js";
import { isFilesystemError } from "../../exec/redirections.js";
import { parseFlags, UsageError } from "../flags.js";
import { quote } from "../links/output.js";
import { NOT_A_DIRECTORY } from "../operand.js";
import {
  BUSY,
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

export const mv: Command = (context) => {
  let operands: readonly string[];
  try {
    operands = parseFlags(context.argv, { boolean: new Set(), valued: new Set() }).operands;
  } catch (error) {
    if (error instanceof UsageError) return fail(context, error.message, 2);
    throw error;
  }
  const typed = operands[operands.length - 1];
  const sources = operands.slice(0, -1);
  if (typed === undefined || sources.length === 0) {
    return fail(context, "usage: mv SOURCE... DEST", 2);
  }
  const to = destinationOf(context, typed);
  if (to.kind === "unusable") return fail(context, `cannot stat ${quote(typed)}: ${to.reason}`);
  if (sources.length > 1 && to.kind !== "directory") {
    return fail(context, `target ${quote(typed)}: ${whyNoDirectory(context, typed)}`);
  }

  const move = new Move(context, to, typed);
  let status = 0;
  for (const source of sources) {
    const failure = move.source(source);
    if (failure === null) continue;
    context.warn(failure);
    status = 1;
  }
  return result(nothing(), status);
};

class Move {
  /** What this command put into the directory: GNU mv does not replace that again. */
  readonly #created = new Set<string>();
  /** Real paths of the sources' directories, until a directory or a link has moved. */
  readonly #parents = new Map<string, string>();

  constructor(
    private readonly context: CommandContext,
    private readonly to: Destination,
    private readonly typed: string,
  ) {}

  /** The message when the source stays where it is. */
  source(operand: string): string | null {
    const { context } = this;
    const to = this.to;
    const found = lookAt(context, operand);
    if (found.reason !== null) return `cannot stat ${quote(operand)}: ${found.reason}`;
    const { path, stat } = found;
    const shown = quote(shownIn(to, this.typed, lastName(operand)));
    const refuse = (reason: string): string =>
      `cannot move ${quote(operand)} to ${shown}: ${reason}`;

    if (to.kind === "nowhere") return refuse(to.reason);
    if (found.ending === "dots") return refuse(BUSY);
    const cannotGo = to.kind === "name" && to.onlyDirectory && stat.type !== "dir";
    if (found.throughLink || cannotGo) return refuse(NOT_A_DIRECTORY);

    const leaf = leafOf(path);
    const target = pathIn(context, to, leaf);
    if (this.#created.has(leaf) && stat.type !== "dir") {
      return `will not overwrite just-created ${shown} with ${quote(operand)}`;
    }
    if (this.#isSame(path, stat, target)) {
      return `${quote(operand)} and ${shown} are the same file`;
    }
    try {
      context.fs.rename(path, target);
    } catch (error) {
      if (!isFilesystemError(error)) throw error;
      if (stat.type === "dir" && error.code === "EINVAL") {
        return `cannot move ${quote(operand)} to a subdirectory of itself, ${shown}`;
      }
      if (stat.type === "dir" && error.code === "ENOTDIR") {
        return `cannot overwrite non-directory ${shown} with directory ${quote(operand)}`;
      }
      if (error.code === "EISDIR") {
        return `cannot overwrite directory ${shown} with non-directory ${quote(operand)}`;
      }
      if (error.code === "ENOTEMPTY") return `cannot overwrite ${shown}: ${strerror(error)}`;
      return refuse(strerror(error));
    }
    if (to.kind === "directory") this.#created.add(leaf);
    if (stat.type !== "file") this.#parents.clear();
    return null;
  }

  /**
   * Whether the target is the source by a second path, or what the source leads to. The
   * rename would then lose a file, or say it moved one that is still in its place.
   */
  #isSame(path: string, stat: Stat, target: string): boolean {
    const { fs } = this.context;
    if (path === target) return true;
    if (stat.type === "dir") return false;
    if (stat.type === "symlink" || stat.nlink > 1) {
      const there = fs.stat(target)?.ino;
      if (there === undefined) return false;
      const own = stat.type === "symlink" ? openInode(this.context, path) : stat.ino;
      if (there === own) return true;
    }
    if (leafOf(path) !== leafOf(target)) return false;
    return this.#realParent(path) === this.#realParent(target);
  }

  #realParent(path: string): string | null {
    const parent = dirname(path);
    const known = this.#parents.get(parent);
    if (known !== undefined) return known;
    try {
      const real = this.context.fs.realpath(parent);
      this.#parents.set(parent, real);
      return real;
    } catch (error) {
      if (!isFilesystemError(error)) throw error;
      return null;
    }
  }
}

/** The inode a link leads to; null when it dangles or loops. */
export function openInode(context: CommandContext, path: string): number | null {
  try {
    return context.fs.statTarget(path)?.ino ?? null;
  } catch (error) {
    if (!isFilesystemError(error)) throw error;
    return null;
  }
}
