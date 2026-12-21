// GNU and uutils cat refuse to copy a non-empty file onto itself: appending a
// file to itself never reaches its end. Only `>> file` can trigger it, since
// `> file` is empty by the time cat reads it. Stdin from `< file` compares by
// inode, as GNU cat does, at one stat of the output; operands compare by
// resolved path, so they cost no operation unless one names the output.

import type { Stat } from "../../../fs/types.js";
import { resolve } from "../../exec/arguments.js";
import type { CommandContext } from "../../exec/context.js";

const MESSAGE = "input file is output file";

export class SameFileGuard {
  readonly #context: CommandContext;
  #output: Stat | null | undefined;

  constructor(context: CommandContext) {
    this.#context = context;
  }

  /** Whether an input may be refused, so cat reads its inputs one by one, in order. */
  names(operands: readonly string[]): boolean {
    const { appendPath, stdinIno } = this.#context.redirected;
    if (appendPath === null) return false;
    const inputs = operands.length === 0 ? ["-"] : operands;
    return inputs.some((operand) =>
      operand === "-" ? stdinIno !== null : resolve(this.#context.cwd, operand) === appendPath,
    );
  }

  /** True when the input is refused; the diagnostic is already written. */
  refuses(operand: string): boolean {
    const { appendPath, stdinIno } = this.#context.redirected;
    if (appendPath === null) return false;
    const same =
      operand === "-"
        ? stdinIno !== null && this.#nonEmptyOutput(appendPath)?.ino === stdinIno
        : resolve(this.#context.cwd, operand) === appendPath &&
          this.#nonEmptyOutput(appendPath) !== null;
    if (!same) return false;
    this.#context.warn(`${operand}: ${MESSAGE}`);
    return true;
  }

  #nonEmptyOutput(path: string): Stat | null {
    if (this.#output === undefined) this.#output = this.#context.fs.statTarget(path);
    const stat = this.#output;
    return stat !== null && stat.type === "file" && stat.size > 0 ? stat : null;
  }
}
