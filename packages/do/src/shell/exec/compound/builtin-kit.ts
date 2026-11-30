// What every executor builtin returns and how it reports, shared by
// `builtins.ts` and `read.ts`.

import { type ByteStream, encode } from "../bytes.js";
import { type CommandContext, type CommandResult, result } from "../context.js";
import type { Flow, Frame } from "./frame.js";

export interface BuiltinOutcome {
  readonly result: CommandResult;
  readonly flow: Flow | null;
}

export type ShellBuiltin = (
  context: CommandContext,
  frame: Frame,
) => BuiltinOutcome | Promise<BuiltinOutcome>;

export const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

function* nothing(): ByteStream {
  // Builtins report through diagnostics only.
}

export function done(status: number, flow: Flow | null = null): BuiltinOutcome {
  return { result: result(nothing(), status), flow };
}

/** A diagnostic with Bash's `bash: line N:` prefix. */
export function located(context: CommandContext, message: string): void {
  context.diagnostic(encode(`${context.location}: ${message}\n`));
}

/** An option or form this shell does not implement, refused by name. */
export function refuse(context: CommandContext, message: string): BuiltinOutcome {
  context.warn(message);
  return done(2);
}

/** Splitting uses a fixed default IFS, so a script may not change it. */
export function changesIfs(operands: readonly string[]): boolean {
  return operands.some((operand) => /^IFS(\+?=|$)/.test(operand));
}
