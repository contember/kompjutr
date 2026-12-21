// GNU and uutils cat refuse to copy a non-empty file onto itself: appending a
// file to itself never reaches its end. Only `>> file` can trigger it, since
// `> file` is empty by the time cat reads it. Inputs compare by resolved path,
// so the check costs no operation unless one names the output.

import { resolve } from "../../exec/arguments.js";
import type { CommandContext } from "../../exec/context.js";

const MESSAGE = "input file is output file";

export class SameFileGuard {
  readonly #context: CommandContext;
  #nonEmpty: boolean | undefined;

  constructor(context: CommandContext) {
    this.#context = context;
  }

  /** Whether an input may be refused, so cat reads its inputs one by one, in order. */
  names(operands: readonly string[]): boolean {
    const output = this.#context.redirected.appendPath;
    if (output === null) return false;
    const inputs = operands.length === 0 ? ["-"] : operands;
    return inputs.some((operand) => this.#path(operand) === output);
  }

  /** True when the input is refused; the diagnostic is already written. */
  refuses(operand: string): boolean {
    const output = this.#context.redirected.appendPath;
    if (output === null || this.#path(operand) !== output || !this.#outputNonEmpty(output)) {
      return false;
    }
    this.#context.warn(`${operand}: ${MESSAGE}`);
    return true;
  }

  #path(operand: string): string | null {
    return operand === "-"
      ? this.#context.redirected.stdinPath
      : resolve(this.#context.cwd, operand);
  }

  #outputNonEmpty(output: string): boolean {
    if (this.#nonEmpty === undefined) {
      const stat = this.#context.fs.statTarget(output);
      this.#nonEmpty = stat !== null && stat.type === "file" && stat.size > 0;
    }
    return this.#nonEmpty;
  }
}
