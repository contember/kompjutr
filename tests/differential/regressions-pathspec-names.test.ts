// Pathspecs that name the repository's root or a submodule, and those that only look like it.

import { describe, expect, it } from "vitest";
import type { Op } from "../helpers/differential/ops.js";
import { expectAgreement } from "../helpers/differential/run.js";
import { createWorld } from "../helpers/differential/world.js";

const write = (path: string, text: string): Op => ({ op: "write", path, content: { text } });
const cli = (...argv: string[]): Op => ({ op: "cli", cwd: "", argv });
const ENGINES = ["local", "durable-object"] as const;

describe("rm of the root", () => {
  const setup: Op[] = [
    write("a.txt", "one\n"),
    write("dir/b.txt", "one\n"),
    { op: "addAll" },
    { op: "commit", message: "one" },
  ];

  it.each(["/", "//", "", "/a.txt", "/dir", ".", "./", ".//", "./."])(
    "as Git: '%s'",
    async (path) => {
      for (const engine of ENGINES) {
        for (const more of [{}, { cached: true }, { force: true }]) {
          for (const paths of [[path], ["a.txt", path]]) {
            const rm: Op = { op: "rm", paths, recursive: true, ...more };
            await expectAgreement({ start: "init", engine, setup, ops: [rm] });
          }
        }
      }
    },
  );
});

describe("a closing slash on a submodule whose name holds pattern characters", () => {
  const MOVED: Op = { op: "checkoutPaths", ref: "origin/feature", paths: ["s*", "v?/only"] };
  const NAMES = ["s*/", "[x]/dep/", "v?/only/", "[x]/", "s?/", "x/dep/"];

  it.each(NAMES.flatMap((name) => ENGINES.map((engine) => [name, engine] as const)))(
    "%s, %s",
    async (name, engine) => {
      for (const ops of [
        [{ op: "add", paths: [name] }],
        [{ op: "checkoutPaths", ref: "origin/feature", paths: [name] }],
        [{ op: "checkoutPaths", ref: "origin/main", paths: [name, "README.md"] }],
        [cli("add", "--", name)],
        [cli("reset", "--", name)],
        [cli("restore", "--", name)],
        // Git reports the directory of a submodule HEAD lacks as deleted; kompjutr makes none.
        ...(name === "v?/only/" ? [] : [[cli("restore", "--source=HEAD", "--", name)]]),
        [cli("checkout", "origin/feature", "--", name)],
        [{ op: "rm", paths: [name], recursive: true, force: true }],
      ] satisfies Op[][]) {
        await expectAgreement({
          start: "clone-gitlink-patterns",
          engine,
          setup: [MOVED, write("sx/a.txt", "two\n"), write("x/dep/a.txt", "two\n")],
          ops,
        });
      }
    },
  );

  it.each(ENGINES)("is read, %s", async (engine) => {
    const world = await createWorld("clone-gitlink-patterns", engine);
    try {
      for (const op of [MOVED, write("sx/a.txt", "two\n")]) {
        await world.applyKompjutr(op);
        world.applyGit(op);
      }
      const { git } = world.engine;
      for (const name of NAMES) {
        for (const argv of [["ls-files"], ["status", "--porcelain"]]) {
          const ours = await git.runCli({ argv: [...argv, "--", name], cwd: "/" });
          const theirs = world.mirror.git(...argv, "--", name);
          expect([argv, name, ours.stderr, ours.stdout.trimEnd()]).toEqual([
            argv,
            name,
            "",
            theirs,
          ]);
        }
        const listed = world.mirror.git("ls-tree", "-r", "--name-only", "HEAD").split("\n");
        const expected = world.mirror.git("ls-files", "--with-tree=HEAD", "--", name).split("\n");
        expect([name, await git.lsFiles({ ref: "HEAD", paths: [name] })]).toEqual([
          name,
          listed.filter((path) => expected.includes(path)),
        ]);
      }
    } finally {
      await world.dispose();
    }
  });
});
