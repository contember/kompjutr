import type { Stat } from "../../fs/types.js";

export interface FileDestination {
  readonly kind: "file";
  readonly path: string;
  /** The target as the command line spelled it, which Bash's diagnostic names. */
  readonly operand: string;
  readonly append: boolean;
  /** The stderr bound before this target, where Bash reports that it failed. */
  readonly stderr: OutputDestination;
  opened: boolean;
  /** The file once a write has opened it; the command may give its name to another. */
  inode: number | undefined;
}

export type OutputDestination =
  | { readonly kind: "output" }
  | { readonly kind: "diagnostic" }
  | { readonly kind: "drop" }
  | FileDestination;

/** `< file`, opened in order with the output files; `target` is its stat once opened. */
export interface InputFile {
  readonly kind: "input";
  readonly path: string;
  /** The target as the command line spelled it, which Bash's diagnostic names. */
  readonly operand: string;
  /** The stderr bound before this target, where Bash reports that it failed. */
  readonly stderr: OutputDestination;
  target: Stat | null;
}

export type StdinSource = InputFile | { readonly kind: "text"; readonly text: string };

export interface ResolvedRedirections {
  readonly stdin: StdinSource | null;
  readonly output: OutputDestination;
  readonly stdout: OutputDestination;
  readonly stderr: OutputDestination;
  /** Every file target in command-line order, the order Bash opens them. */
  readonly files: readonly (FileDestination | InputFile)[];
}

export interface HeldChunk {
  readonly bytes: Uint8Array;
  release(): void;
}
