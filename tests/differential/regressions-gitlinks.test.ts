// Submodule entries through the commands that materialise a tree. The index keeps one row
// per gitlink, so the commit after a clone or a switch names the same submodules.

import { describe, expect, it } from "vitest";
import type { Op } from "../helpers/differential/ops.js";
import { expectAgreement } from "../helpers/differential/run.js";
import { createWorld } from "../helpers/differential/world.js";

const write = (path: string, text: string): Op => ({ op: "write", path, content: { text } });
/** kompjutr makes no local branch from a remote one on its own. */
const FEATURE: Op = { op: "branch", name: "feature", startPoint: "origin/feature" };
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
    FEATURE,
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
  "a forced switch": [FEATURE, { op: "checkout", ref: "feature", force: true }, ...COMMIT_ALL],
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
  "a removal over a staged submodule update": [
    { op: "checkoutPaths", ref: "origin/feature", paths: ["sub"] },
    { op: "rm", paths: ["sub"] },
    { op: "rm", paths: ["sub"], cached: true },
  ],
  "a removal of a submodule named as a directory": [{ op: "rm", paths: ["sub/"] }, COMMIT],
  "a removal with content in the submodule's directory": [
    write("sub/inner.txt", "inner\n"),
    { op: "rm", paths: ["sub"] },
    { op: "rm", paths: ["sub"], recursive: true },
    { op: "rm", paths: ["sub"], cached: true },
  ],
  "a removal where a file stands at the directory above": [
    write("dir", "mine\n"),
    { op: "rm", paths: ["dir/x.txt"] },
  ],
  "a hard reset over a file in the submodule's place": [
    write("sub", "a file\n"),
    { op: "reset", hard: true },
    ...COMMIT_ALL,
  ],
  "a forced switch over a file in the submodule's place": [
    FEATURE,
    write("sub", "a file\n"),
    { op: "checkout", ref: "feature", force: true },
  ],
  "a restore over a file in the submodule's place": [
    write("sub", "a file\n"),
    { op: "checkoutPaths", ref: "HEAD", paths: ["sub"] },
  ],
  "content in the submodule's directory": [
    FEATURE,
    write("sub/inner.txt", "inner\n"),
    { op: "status" },
    ...COMMIT_ALL,
    { op: "checkout", ref: "feature" },
  ],
  "a path inside a submodule named to add": [
    write("sub/inner.txt", "inner\n"),
    { op: "add", paths: ["sub/inner.txt"] },
  ],
  "a glob inside a submodule named to add": [
    write("sub/inner.txt", "inner\n"),
    { op: "add", paths: ["sub/*"] },
  ],
  "a clean with content in the submodule's directory": [
    write("sub/inner.txt", "inner\n"),
    write("loose/file.txt", "loose\n"),
    { op: "clean", directories: true },
  ],
  "a file in the submodule's place": [
    FEATURE,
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

  it.each(["local", "durable-object"] as const)(
    "no command lists or cleans what lies in a submodule, %s",
    async (kind) => {
      const world = await createWorld("clone-gitlinks", kind);
      try {
        const { git } = world.engine;
        for (const path of ["sub/inner.txt", "loose.txt"]) {
          world.engine.write(path, Buffer.from("x\n"), false);
        }
        for (const untrackedFiles of ["normal", "all"] as const) {
          const rows = await git.status({ untrackedFiles });
          expect(rows.map((row) => row.path)).toEqual(["loose.txt"]);
        }
        expect(await git.status({ paths: ["sub/inner.txt"] })).toEqual([]);
        expect(await git.lsFiles({ others: true })).toEqual(["loose.txt"]);
        for (const directories of [false, true]) {
          expect(await git.clean({ paths: ["sub", "sub/inner.txt"], directories })).toEqual([]);
        }
        const left = world.engine.read().map((entry) => entry.path);
        expect(left).toContain("sub/inner.txt");
      } finally {
        await world.dispose();
      }
    },
  );

  it.each(["local", "durable-object"] as const)(
    "a switch never drops work in the place of a submodule it brings, %s",
    async (kind) => {
      const world = await createWorld("clone-gitlinks", kind);
      try {
        const { engine } = world;
        const git = (...argv: string[]) => engine.git.runCli({ argv });
        expect((await git("checkout", "-b", "plain", "origin/main~1")).exitCode).toBe(0);
        engine.write("sub/work.txt", Buffer.from("work\n"), false);
        await engine.git.add({ paths: [], all: true });
        expect((await git("checkout", "-b", "linked", "origin/main")).stderr).toMatch(
          /local changes to sub\/work\.txt would be overwritten/,
        );
        expect(await engine.git.lsFiles()).toContain("sub/work.txt");
        expect(engine.read().map((entry) => entry.path)).toContain("sub/work.txt");
      } finally {
        await world.dispose();
      }
    },
  );

  it.each(["local", "durable-object"] as const)(
    "a forced removal keeps the submodule's content and a file above it, %s",
    async (kind) => {
      const world = await createWorld("clone-gitlinks", kind);
      try {
        const { engine } = world;
        engine.write("sub/inner.txt", Buffer.from("inner\n"), false);
        engine.write("libs", Buffer.from("mine\n"), false);
        await engine.git.rm({ paths: ["sub", "libs/dep"], force: true });
        expect((await engine.git.lsFiles()).filter((path) => /^(sub|libs)/.test(path))).toEqual([]);
        const left = engine.read().map((entry) => entry.path);
        expect(left).toEqual(expect.arrayContaining(["sub/inner.txt", "libs"]));
      } finally {
        await world.dispose();
      }
    },
  );
});
