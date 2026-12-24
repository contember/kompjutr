import { ShellLimitError } from "../limits.js";

/**
 * A word that cannot expand: `set -u` met an unset name, `${NAME:?word}`
 * fired, arithmetic failed, or `${1:=word}` tried to assign. Bash reports it
 * and ends the shell that expanded it; the last two end it with `status` 1,
 * the others with the shell's fatal status.
 */
export class ExpansionFailure extends Error {
  readonly status: number | null;

  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = "ExpansionFailure";
    this.status = status;
  }
}

/** Arguments one command may be given. */
export const ARGUMENT_COUNT_MAX = 10_000;

export function argumentLimit(): ShellLimitError {
  return new ShellLimitError(
    "arguments",
    `E2BIG: expanded argv exceeds ${ARGUMENT_COUNT_MAX} entries`,
  );
}
