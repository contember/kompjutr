/**
 * A word that cannot expand: `set -u` met an unset name, `${NAME:?word}`
 * fired, or arithmetic failed. Bash reports it and ends the shell that
 * expanded it; an arithmetic failure ends it with `status` 1, the others with
 * the shell's fatal status.
 */
export class ExpansionFailure extends Error {
  readonly status: number | null;

  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = "ExpansionFailure";
    this.status = status;
  }
}
