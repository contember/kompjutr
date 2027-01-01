import type { Totals } from "./counting.js";

/** `text` appended to the fixture's file, or the whole content of a new file. */
export interface FileEdit {
  path: string;
  text: string;
}

export type Operation =
  | { op: "construct" }
  | { op: "write"; files: FileEdit[] }
  | { op: "unpack"; root: string; files: number }
  | { op: "clone"; url: string; depth: number | null }
  | { op: "status"; expect: number | null }
  | { op: "log"; depth: number }
  | { op: "diff"; expect: number }
  | { op: "diffSummary"; expect: number }
  | { op: "addAll" }
  | { op: "commit"; message: string }
  /** The whole worktree as a detached commit, through a scratch index. */
  | { op: "snapshot" }
  | { op: "divergence"; current: string; upstream: string }
  | { op: "push"; branch: string }
  | { op: "fetch" }
  | { op: "checkout"; ref: string; paths?: string[] }
  | { op: "newBranch"; name: string }
  | { op: "resetHard" }
  | { op: "worktreeAdd"; root: string; branch: string }
  | { op: "worktreeRemove"; root: string }
  /** Re-hashes every file below `root` and compares the tree with `ref`. */
  | { op: "verifyWorktree"; root: string; ref: string }
  | { op: "merge"; theirs: string; fastForwardOnly: boolean }
  | { op: "rebase"; upstream: string }
  | { op: "maintenance" };

export interface StepRequest {
  operation: Operation;
  /** The runner owns the clock, so timestamps survive an eviction and repeat between runs. */
  nowMs: number;
}

export interface StepResult extends Totals {
  /** Calls of the API the operation needed; only maintenance makes more than one. */
  calls: number;
  databaseBytes: number;
}

export interface VerifyResult {
  head: string;
  main: string;
  tree: string;
  worktreeTree: string;
  trackedFiles: number;
  changes: number;
}
