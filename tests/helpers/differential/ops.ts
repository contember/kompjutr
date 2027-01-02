// The operation vocabulary of the differential tester. Every op is plain JSON,
// so a shrunk failing sequence prints as a repro that pastes straight into a
// regression test.

import type { EngineKind } from "./engine.js";

/** File bytes: readable text, or arbitrary bytes as hex. */
export type Content = { text: string } | { hex: string };

export type Op =
  // -- the working tree, written straight to disk on both sides
  | { op: "write"; path: string; content: Content; executable?: boolean }
  | { op: "remove"; path: string }
  | { op: "symlink"; path: string; target: string }
  // -- index and commits
  | { op: "add"; paths: string[] }
  | { op: "addAll"; update?: boolean }
  | { op: "rm"; paths: string[]; cached?: boolean; recursive?: boolean; force?: boolean }
  | { op: "mv"; from: string; to: string }
  | { op: "commit"; message: string; amend?: boolean; allowEmpty?: boolean; all?: boolean }
  | { op: "reset"; ref?: string; hard?: boolean; paths?: string[] }
  | { op: "clean"; directories?: boolean; paths?: string[] }
  /** Reseals kompjutr's index tracker; the comparison's own status is undone. */
  | { op: "status" }
  /** The whole worktree over `ref`'s tree as a commit at `refs/snapshots/<name>`, through a scratch index. */
  | { op: "snapshot"; name: string; ref: string; update?: boolean }
  /** A command line run in a folder of the repository. */
  | { op: "cli"; cwd: string; argv: string[] }
  // -- refs
  | { op: "branch"; name: string; startPoint?: string; force?: boolean }
  | { op: "branchDelete"; name: string; force?: boolean }
  | { op: "branchRename"; from: string; to: string }
  | { op: "checkout"; ref: string; force?: boolean }
  | { op: "checkoutNew"; name: string; startPoint?: string }
  | { op: "checkoutPaths"; ref: string; paths: string[] }
  | { op: "tag"; name: string; object?: string; force?: boolean }
  | { op: "tagDelete"; name: string }
  // -- integration
  | { op: "merge"; theirs: string; message: string; mode?: "no-ff" | "ff-only"; noCommit?: boolean }
  | { op: "mergeContinue"; message: string }
  | { op: "mergeAbort" }
  | { op: "cherryPick"; source: string }
  | { op: "cherryPickContinue" }
  | { op: "cherryPickSkip" }
  | { op: "cherryPickAbort" }
  | { op: "revert"; source: string }
  | { op: "revertContinue" }
  | { op: "revertSkip" }
  | { op: "revertAbort" }
  | { op: "rebase"; upstream: string }
  | { op: "rebaseContinue" }
  | { op: "rebaseSkip" }
  | { op: "rebaseAbort" }
  // -- network, only in a world started from a clone
  | { op: "fetch"; prune?: boolean }
  | { op: "push"; ref: string; force?: boolean; delete?: boolean }
  | { op: "pull"; message: string; mode?: "no-ff" | "ff-only" }
  /** A colleague commits on `branch` and pushes it to both origins. */
  | { op: "peerCommit"; branch: string; path: string; content: Content; message: string }
  // -- storage: kompjutr repacks loose objects, git runs `gc`
  | { op: "maintenance" }
  // -- the process lifecycle: kompjutr closes and reopens its database
  | { op: "reopen" };

export type OpKind = Op["op"];

/**
 * How a world starts: an empty `init` with a sealed index tracker or, before the first
 * status, without one; or a clone of a seeded origin, whose branches hold gitlinks in
 * `clone-gitlinks`, under names with pattern characters in `clone-gitlink-patterns`.
 */
export type WorldStart =
  | "init"
  | "init-unsealed"
  | "clone"
  | "clone-gitlinks"
  | "clone-gitlink-patterns";

export interface Scenario {
  /** Played before `ops` without comparing the sides; each op must succeed on both. */
  setup?: readonly Op[];
  start: WorldStart;
  /** The kompjutr composition; the local one when absent. */
  engine?: EngineKind;
  ops: Op[];
}

export function contentBytes(content: Content): Buffer {
  return "text" in content ? Buffer.from(content.text, "utf8") : Buffer.from(content.hex, "hex");
}

/** One line per op, for failure reports. */
export function describeScenario(scenario: Scenario): string {
  const lines = [...(scenario.setup ?? []), ...scenario.ops].map(
    (op, index) => `  ${index + 1}. ${JSON.stringify(op)}`,
  );
  return [`start: ${scenario.start}, engine: ${scenario.engine ?? "local"}`, ...lines].join("\n");
}
