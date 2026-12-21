// GNU and uutils cat refuse to copy a non-empty file onto itself: appending a
// file to itself never reaches its end. Only `>> file` can trigger it, since
// `> file` is empty by the time cat reads it. Operands compare by resolved
// path, so the check costs no operation unless one names the output.

import type { Stat } from "../../../fs/types.js";
import type { CommandContext } from "../../exec/context.js";

const MESSAGE = "input file is output file";

export class SameFileGuard {
  readonly #context: CommandContext;
  #output: Stat | null | undefined;

  constructor(context: CommandContext) {
    this.#context = context;
  }

  /** True when stdin is refused; the diagnostic is already written. */
  stdin(): boolean {
    const ino = this.#context.redirected.stdinIno;
    if (ino === null || this.#context.redirected.appendPath === null) return false;
    return this.#nonEmptyOutput()?.ino === ino && this.#refuse("-");
  }

  /** True when the operand, resolved to `path`, is refused. */
  operand(operand: string, path: string): boolean {
    if (path !== this.#context.redirected.appendPath) return false;
    return this.#nonEmptyOutput() !== null && this.#refuse(operand);
  }

  #nonEmptyOutput(): Stat | null {
    const path = this.#context.redirected.appendPath;
    if (this.#output === undefined) {
      this.#output = path === null ? null : this.#context.fs.statTarget(path);
    }
    const stat = this.#output;
    return stat !== null && stat.type === "file" && stat.size > 0 ? stat : null;
  }

  #refuse(operand: string): true {
    this.#context.warn(`${operand}: ${MESSAGE}`);
    return true;
  }
}
