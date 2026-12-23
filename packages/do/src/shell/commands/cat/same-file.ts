// GNU and uutils cat refuse to copy a non-empty file onto itself: appending a
// file to itself never reaches its end. Only `>> file` can trigger it, since
// `> file` is empty by the time cat reads it. Inputs compare by inode, as GNU
// cat does, so a link is recognised; that costs one stat of the output and one
// of each operand, paid only under `>>`.

import type { Stat } from "../../../fs/types.js";
import { resolve } from "../../exec/arguments.js";
import type { CommandContext } from "../../exec/context.js";

const MESSAGE = "input file is output file";

export class SameFileGuard {
  readonly #context: CommandContext;
  #output: Stat | null | undefined;
  readonly #same = new Map<string, boolean>();

  constructor(context: CommandContext) {
    this.#context = context;
  }

  /** Whether an input may be refused, so cat reads its inputs one by one, in order. */
  names(operands: readonly string[]): boolean {
    const { appendPath } = this.#context.redirected;
    if (appendPath === null) return false;
    const inputs = operands.length === 0 ? ["-"] : operands;
    // Without operands only stdin counts, and its inode is known.
    if (inputs.every((operand) => operand === "-") && this.#context.redirected.stdinIno === null) {
      return false;
    }
    const output = this.#outputStat(appendPath);
    // An empty output is refused only after an earlier input filled it.
    if (output === null || (output.size === 0 && inputs.length === 1)) return false;
    return inputs.some((operand) => this.#isOutput(operand, appendPath));
  }

  /**
   * True when the input is refused; the diagnostic is already written.
   * `wrote`: this cat already put bytes out, which the stat may not show yet.
   */
  refuses(operand: string, wrote: boolean): boolean {
    const { appendPath } = this.#context.redirected;
    if (appendPath === null || !this.#isOutput(operand, appendPath)) return false;
    const output = this.#outputStat(appendPath);
    if (output?.type !== "file" || (output.size === 0 && !wrote)) return false;
    this.#context.warn(`${operand}: ${MESSAGE}`);
    return true;
  }

  #isOutput(operand: string, appendPath: string): boolean {
    let same = this.#same.get(operand);
    if (same === undefined) {
      const ino = this.#inputIno(operand);
      same = ino !== null && this.#outputStat(appendPath)?.ino === ino;
      this.#same.set(operand, same);
    }
    return same;
  }

  #inputIno(operand: string): number | null {
    if (operand === "-") return this.#context.redirected.stdinIno;
    return this.#context.fs.statTarget(resolve(this.#context.cwd, operand))?.ino ?? null;
  }

  #outputStat(path: string): Stat | null {
    if (this.#output === undefined) this.#output = this.#context.fs.statTarget(path);
    return this.#output;
  }
}
