// GNU and uutils cat refuse to copy a non-empty file onto itself: appending a
// file to itself never reaches its end. Only `>> file` can trigger it, since
// `> file` is empty by the time cat reads it. Inputs compare by inode, as GNU
// cat does, so a link is recognised. A batched read returns no inode, so there
// an operand is asked for its own only when its size is the output's.

import type { Stat } from "../../../fs/types.js";
import { resolve } from "../../exec/arguments.js";
import type { CommandContext } from "../../exec/context.js";

const MESSAGE = "input file is output file";

export class SameFileGuard {
  readonly #context: CommandContext;
  #output: Stat | null | undefined;
  /** Whether this cat already put bytes out, which a stat of the output may not show yet. */
  wrote = false;

  constructor(context: CommandContext) {
    this.#context = context;
  }

  /** Whether part of the output's new content is already on its way. */
  get isAppending(): boolean {
    return this.wrote && this.#context.redirected.appendPath !== null;
  }

  /** Whether an input names the output outright, so cat reads its inputs one by one, in order. */
  names(operands: readonly string[]): boolean {
    const { appendPath, stdinIno } = this.#context.redirected;
    if (appendPath === null) return false;
    const inputs = operands.length === 0 ? ["-"] : operands;
    return inputs.some((operand) =>
      operand === "-" ? stdinIno !== null : this.#path(operand) === appendPath,
    );
  }

  /** Refuse, before it is looked up, stdin or an operand that names the output outright. */
  refusesNamed(operand: string): boolean {
    const { appendPath, stdinIno } = this.#context.redirected;
    if (appendPath === null) return false;
    if (operand === "-") return stdinIno !== null && this.refusesInode(operand, stdinIno);
    return this.#path(operand) === appendPath && this.#refuse(operand, this.#current(appendPath));
  }

  /** Refuse an input whose inode is known. */
  refusesInode(operand: string, ino: number): boolean {
    const { appendPath } = this.#context.redirected;
    if (appendPath === null) return false;
    const output = this.#current(appendPath);
    return output?.ino === ino && this.#refuse(operand, output);
  }

  /** The output as it stands right after a batched read; null when no operand can be it. */
  afterBatch(): Stat | null {
    const { appendPath } = this.#context.redirected;
    if (appendPath === null) return null;
    this.#output = this.#context.fs.statTarget(appendPath);
    return this.#output;
  }

  /** Refuse an operand of the batch `output` was taken after. */
  refusesRead(operand: string, size: number, output: Stat | null): boolean {
    if (output === null || output.size !== size || (size === 0 && !this.wrote)) return false;
    const input = this.#context.fs.statTarget(this.#path(operand));
    return input?.ino === output.ino && this.#refuse(operand, output);
  }

  #refuse(operand: string, output: Stat | null): boolean {
    if (output?.type !== "file" || (output.size === 0 && !this.wrote)) return false;
    this.#context.warn(`${operand}: ${MESSAGE}`);
    return true;
  }

  #path(operand: string): string {
    return resolve(this.#context.cwd, operand);
  }

  #current(path: string): Stat | null {
    // An output still missing may have been created since by an earlier input.
    this.#output ??= this.#context.fs.statTarget(path);
    return this.#output;
  }
}
