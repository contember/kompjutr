// Submodule entries through the commands that materialise a tree. The index keeps one row
// per gitlink, so the commit after a clone or a switch names the same submodules.

import { describe, it } from "vitest";
import type { Op } from "../helpers/differential/ops.js";
import { expectAgreement } from "../helpers/differential/run.js";

const write = (path: string, text: string): Op => ({ op: "write", path, content: { text } });
const COMMIT: Op = { op: "commit", message: "after" };
const COMMIT_ALL: Op[] = [write("loose.txt", "loose\n"), { op: "addAll" }, COMMIT];

const SCENARIOS: Record<string, Op[]> = {
  "status right after the clone": [{ op: "status" }],
  "a commit of one added path": [
    write("README.md", "edited\n"),
    { op: "add", paths: ["README.md"] },
    COMMIT,
  ],
  "a commit of everything": COMMIT_ALL,
  "a switch to a branch with other submodules and back": [
    { op: "checkout", ref: "feature" },
    { op: "status" },
    ...COMMIT_ALL,
    { op: "checkout", ref: "main" },
    write("README.md", "edited\n"),
    { op: "addAll" },
    COMMIT,
  ],
  "a new branch from another start point": [
    { op: "checkoutNew", name: "topic", startPoint: "origin/feature" },
    ...COMMIT_ALL,
  ],
  "a forced switch": [{ op: "checkout", ref: "feature", force: true }, ...COMMIT_ALL],
  "a hard reset": [{ op: "reset", hard: true }, ...COMMIT_ALL],
  "a mixed reset, then everything added": [{ op: "reset" }, ...COMMIT_ALL],
  "a restore of the submodule path": [
    { op: "checkoutPaths", ref: "HEAD", paths: ["sub"] },
    { op: "checkoutPaths", ref: "origin/feature", paths: ["sub"] },
    COMMIT,
  ],
  "a merge that leaves the submodules alone": [
    { op: "merge", theirs: "origin/feature~1", message: "merge" },
    ...COMMIT_ALL,
  ],
  "a fast-forward pull": [
    { op: "peerCommit", branch: "main", path: "p", content: { text: "p\n" }, message: "peer" },
    { op: "pull", message: "pull" },
    ...COMMIT_ALL,
  ],
  "a cherry-pick": [{ op: "cherryPick", source: "origin/feature~1" }, ...COMMIT_ALL],
  "a submodule taken out of the index": [{ op: "rm", paths: ["sub"], cached: true }, COMMIT],
  // An index written before gitlinks had rows is in the same state.
  "a mixed reset that brings a missing entry back": [
    { op: "rm", paths: ["sub"], cached: true },
    { op: "reset" },
    { op: "status" },
    ...COMMIT_ALL,
  ],
  "a hard reset that brings a missing entry back": [
    { op: "rm", paths: ["sub", "libs/dep"], cached: true },
    { op: "reset", hard: true },
    ...COMMIT_ALL,
  ],
  "a removed submodule": [{ op: "rm", paths: ["sub"] }, COMMIT],
  "content in the submodule's directory": [
    write("sub/inner.txt", "inner\n"),
    { op: "status" },
    ...COMMIT_ALL,
    { op: "checkout", ref: "feature" },
  ],
  "a path inside a submodule named to add": [
    write("sub/inner.txt", "inner\n"),
    { op: "add", paths: ["sub/inner.txt"] },
  ],
  "a file in the submodule's place": [
    write("sub", "a file\n"),
    { op: "status" },
    { op: "addAll" },
    COMMIT,
    { op: "checkout", ref: "feature" },
  ],
};

describe("submodule entries", () => {
  it.each(Object.entries(SCENARIOS))("%s", async (_name, ops) => {
    await expectAgreement({ start: "clone-gitlinks", ops });
  });
});
