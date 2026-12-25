// `rm`: its operands one after another, as GNU rm removes them.
//
// `rm ld ld/f` must not reach a file through the link it has just removed, and
// `rm -r . f` still removes `f`. Removals are nevertheless handed over in batches: an
// operand is looked at before the earlier ones are gone only where that shows the same.

import { dirname } from "../../../fs/path.js";
import type { ByteStream } from "../../exec/bytes.js";
import { type Command, type CommandContext, fail, result } from "../../exec/context.js";
import { strerror } from "../../exec/errno.js";
import { climbsBehindName, resolveName } from "../../exec/files/directory.js";
import { isFilesystemError } from "../../exec/redirections.js";
import { parseFlags, UsageError } from "../flags.js";
import { quote } from "../links/output.js";
import { IS_A_DIRECTORY, NO_SUCH_FILE, NOT_A_DIRECTORY } from "../operand.js";
import { endingOf, type Found, lookAt } from "./operands.js";

function* nothing(): ByteStream {
  // Silent on success.
}

export const rm: Command = (context) => {
  try {
    const parsed = parseFlags(context.argv, {
      boolean: new Set(["-r", "-R", "-f", "--recursive", "--force"]),
      valued: new Set(),
    });
    const flags = new Set(parsed.flags.map((flag) => flag.name));
    const recursive = flags.has("-r") || flags.has("-R") || flags.has("--recursive");
    const force = flags.has("-f") || flags.has("--force");

    if (parsed.operands.length === 0) {
      return force ? result(nothing()) : fail(context, "missing operand", 2);
    }
    const removal = new Removal(context, recursive, force);
    for (const operand of parsed.operands) removal.operand(operand);
    removal.flush();
    return result(nothing(), removal.status);
  } catch (error) {
    if (error instanceof UsageError) return fail(context, error.message, 2);
    throw error;
  }
};

class Removal {
  status = 0;
  /** Paths to remove, and how they were typed. */
  readonly #pending = new Map<string, string>();
  readonly #inodes = new Set<number>();
  /** The directory whose directories and links are pending: a path may lead through them. */
  #through: string | null = null;
  /** The last directory found to be spelled without links. */
  #plain: string | null = null;

  constructor(
    private readonly context: CommandContext,
    private readonly recursive: boolean,
    private readonly force: boolean,
  ) {}

  operand(operand: string): void {
    if (this.#pending.size > 0 && this.#leadsThrough(operand)) this.flush();
    let found = lookAt(this.context, operand);
    if (this.#pending.size > 0 && this.#mayDiffer(found)) {
      this.flush();
      found = lookAt(this.context, operand);
    }
    if (found.reason !== null) {
      const isAbsent = found.reason === NO_SUCH_FILE || found.reason === NOT_A_DIRECTORY;
      if (!(this.force && isAbsent)) this.#cannot(operand, found.reason);
      return;
    }

    const { path, stat } = found;
    if (stat.type === "dir" && !this.recursive) {
      this.#cannot(operand, IS_A_DIRECTORY);
    } else if (found.ending === "dots") {
      this.#complain(`refusing to remove '.' or '..' directory: skipping ${quoted(operand)}`);
    } else if (path === "/") {
      this.#refuseRoot("'/'");
    } else if (found.throughLink) {
      this.#emptyBehindLink(operand, path);
    } else if (stat.type === "dir" && climbsBehindName(operand)) {
      this.#climbedInto(operand, path);
    } else {
      this.#pending.set(path, operand);
      this.#inodes.add(stat.ino);
      if (stat.type !== "file") this.#through = dirname(path);
    }
  }

  /** Whether the way to the operand may lead through a pending removal. */
  #leadsThrough(operand: string): boolean {
    if (endingOf(operand) === "dots") return true;
    if (this.#through === null) return false;
    if (climbsBehindName(operand)) return true;
    const parent = dirname(resolveName(this.context, operand));
    return parent !== this.#through || !this.#isPlain(parent);
  }

  /** Whether what was found may be a pending removal itself, by any path. */
  #mayDiffer(found: Found): boolean {
    return found.reason !== null || found.throughLink || this.#inodes.has(found.stat.ino);
  }

  /** Whether a directory is spelled by its real path, so that nothing in it leads to it. */
  #isPlain(directory: string): boolean {
    if (this.#plain !== directory && this.context.fs.realpath(directory) === directory) {
      this.#plain = directory;
    }
    return this.#plain === directory;
  }

  flush(): void {
    const removals = [...this.#pending];
    this.#pending.clear();
    this.#inodes.clear();
    this.#through = null;
    if (removals.length === 0) return;
    // A range delete: one call, whatever the subtrees hold.
    if (this.#remove(removals.map(([path]) => path)) === null) return;
    // Nothing went away, because one of them cannot. The rest still can.
    for (const [path, operand] of removals) {
      const reason = this.#remove([path]);
      if (reason !== null) this.#cannot(operand, reason);
    }
  }

  /** `d/s/../../d`: with what the directory holds goes the way to it, and then it stays. */
  #climbedInto(operand: string, path: string): void {
    this.flush();
    let reason = this.#empty(path);
    if (reason === null) {
      const isThere = resolveName(this.context, operand) === path;
      reason = isThere ? this.#remove([path]) : this.force ? null : NO_SUCH_FILE;
    }
    if (reason !== null) this.#cannot(operand, reason);
  }

  #remove(paths: readonly string[]): string | null {
    try {
      this.context.fs.removeFiles(paths, { recursive: this.recursive, force: true });
      return null;
    } catch (error) {
      if (!isFilesystemError(error)) throw error;
      return strerror(error);
    }
  }

  /** `ld/`: what the directory holds goes away, the link does not. */
  #emptyBehindLink(operand: string, path: string): void {
    const directory = this.context.fs.realpath(path);
    if (directory === "/") {
      this.#refuseRoot(`${quote(operand)} (same as '/')`);
      return;
    }
    const reason = this.#empty(directory);
    if (reason !== null) this.#cannot(operand, reason);
    else if (!this.force) this.#cannot(operand, NOT_A_DIRECTORY);
  }

  /** Remove what a directory holds, by pages; the reason when something stays. */
  #empty(directory: string): string | null {
    for (;;) {
      const page = this.context.fs.listEntries(directory, { limit: 1_000 });
      const paths = page.items.flatMap(({ entry }) => (entry === null ? [] : [entry.path]));
      if (paths.length === 0) return null;
      const reason = this.#remove(paths);
      if (reason !== null || page.next === null) return reason;
    }
  }

  #refuseRoot(shown: string): void {
    this.#complain(`it is dangerous to operate recursively on ${shown}`);
    this.#complain("use --no-preserve-root to override this failsafe");
  }

  #cannot(operand: string, reason: string): void {
    this.#complain(`cannot remove ${quoted(operand)}: ${reason}`);
  }

  #complain(message: string): void {
    this.context.warn(message);
    this.status = 1;
  }
}

/** GNU rm shows one of the slashes behind a `.` or `..`. */
function quoted(operand: string): string {
  return quote(endingOf(operand) === "dots" ? operand.replace(/\/+$/, "/") : operand);
}
