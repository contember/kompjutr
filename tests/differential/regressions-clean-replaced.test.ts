// `clean` where a directory stands in the place of a tracked file. Git does not list
// what that directory holds, so `clean` must not remove it unseen.

import { describe, expect, it } from "vitest";
import { createEngine } from "../helpers/differential/engine.js";
import type { Op } from "../helpers/differential/ops.js";
import { expectAgreement } from "../helpers/differential/run.js";

const write = (path: string, text: string): Op => ({ op: "write", path, content: { text } });
const BASE: Op[] = [
  write(".gitignore", "*.log\n"),
  write("t", "t\n"),
  write("d/t", "t\n"),
  { op: "addAll" },
  { op: "commit", message: "one" },
  { op: "remove", path: "t" },
  { op: "remove", path: "d/t" },
];
const emptied = (path: string): Op[] => [write(path, "x\n"), { op: "remove", path }];
const SHAPES: Record<string, Op[]> = {
  file: [write("t/x", "x\n")],
  deep: [write("t/c/x", "x\n")],
  "deep and beside": [write("t/c/x", "x\n"), write("t/y", "y\n"), write("other/z", "z\n")],
  nested: [write("d/t/c/x", "x\n"), write("d/u", "u\n")],
  "nested dir beside": [write("d/t/c/x", "x\n"), write("d/u/v", "u\n")],
  "ignored beside": [write("t/c/x", "x\n"), write("t/y.log", "l\n")],
  "empty dir, ignored beside": [...emptied("t/c/x"), write("t/y.log", "l\n")],
  "only ignored": [write("t/c/y.log", "l\n")],
  "empty dir": emptied("t/c/x"),
  "empty beside": [...emptied("t/c/x"), write("t/y", "y\n")],
  staged: [
    write("t/c/x", "x\n"),
    { op: "add", paths: ["t/c/x"] },
    write("t/c/y", "y\n"),
    write("t/e/z", "z\n"),
  ],
  "removed from index": [{ op: "rm", paths: ["t"], cached: true }, write("t/c/x", "x\n")],
};
describe("clean below a directory in a tracked file's place", () => {
  for (const directories of [true, false])
    it.each(Object.entries(SHAPES))(`%s, directories ${directories}`, async (_n, ops) => {
      await expectAgreement({
        start: "init",
        ops: [...BASE, ...ops, { op: "status" }, { op: "clean", directories }],
      });
    });

  it.each(["t", "t/", "t/*", "t/c", "t/c/*", "d/t/", "d/*", "*"])(
    "keeps what git keeps for the pathspec %s",
    async (path) => {
      const ops = [...BASE, write("t/c/x", "x\n"), write("t/y", "y\n"), write("d/t/c/x", "x\n")];
      const clean: Op = { op: "clean", directories: true, paths: [path] };
      await expectAgreement({ start: "init", ops: [...ops, clean] });
      if (path.startsWith("t/c")) return;
      // Git takes directories for a pathspec even without -d; here it has none to take.
      await expectAgreement({ start: "init", ops: [...ops, { ...clean, directories: false }] });
    },
  );

  it.each([
    ["t*/", "t/c/x"],
    ["*/", "t/c/x"],
    ["t*/", "*x"],
  ])("keeps it from %s with %s", async (...paths) => {
    const ops = [...BASE, write("t/c/x", "x\n"), write("t/z.log", "l\n")];
    await expectAgreement({
      start: "init",
      ops: [...ops, { op: "clean", directories: true, paths }],
    });
  });

  it.each(["u?", "*1", "*/u1", "a/u?", "u1", "u1/*", "a/*"])(
    "keeps ignored files of a directory the pathspec %s may name",
    async (path) => {
      for (const ignored of [true, false]) {
        const ops = [...BASE, write("u1/a", "a\n"), write("a/u1/a", "a\n"), write("u1/s/b", "b\n")];
        if (ignored) ops.push(write("u1/x.log", "l\n"), write("a/u1/x.log", "l\n"));
        ops.push({ op: "clean", directories: true, paths: [path] });
        await expectAgreement({ start: "init", ops });
      }
    },
  );

  it.each(["t*", "[ab]", "src/*", "app/[slug]"])(
    "takes the untracked directory %s literally",
    async (name) => {
      for (const ignored of [true, false]) {
        const ops: Op[] = [
          ...BASE,
          write("t0", "t\n"),
          write("a", "a\n"),
          write("src/main.ts", "m\n"),
          write("app/s", "s\n"),
          { op: "addAll" },
          { op: "commit", message: "two" },
          write("t1/secret.log", "s\n"),
          write("src/b/x.log", "s\n"),
          write(`${name}/f`, "f\n"),
          write(`${name}/deep/f`, "f\n"),
        ];
        if (ignored) ops.push(write(`${name}/k.log`, "k\n"));
        await expectAgreement({ start: "init", ops: [...ops, { op: "clean", directories: true }] });
      }
    },
  );

  it.each(["local", "durable-object"] as const)(
    "keeps the siblings of a nested repository, %s",
    async (kind) => {
      const engine = createEngine(kind);
      try {
        await engine.git.init();
        engine.write("t", Buffer.from("t\n"), false);
        await engine.git.add({ paths: ["t"] });
        await engine.git.commit({ message: "one" });
        engine.remove("t");
        engine.write("t/c/x", Buffer.from("x\n"), false);
        await engine.git.init({ dir: "/t/n" });
        for (const paths of [undefined, ["t"], ["t/"], ["t/*"], ["*"]]) {
          expect(await engine.git.clean({ directories: true, paths })).toEqual([]);
        }
        expect(engine.read().map((entry) => entry.path)).toContain("t/c/x");
      } finally {
        engine.dispose();
      }
    },
  );

  it.each(["local", "durable-object"] as const)("names what it removes, %s", async (kind) => {
    const engine = createEngine(kind);
    try {
      await engine.git.init();
      engine.write("t", Buffer.from("t\n"), false);
      await engine.git.add({ paths: ["t"] });
      await engine.git.commit({ message: "one" });
      engine.remove("t");
      engine.write("t/c/x", Buffer.from("x\n"), false);
      for (const dryRun of [true, false]) {
        expect(await engine.git.clean({ directories: true, dryRun })).toEqual([]);
      }
      expect(engine.read().map((entry) => entry.path)).toContain("t/c/x");
      expect(await engine.git.clean({ directories: true, paths: ["t/c"] })).toEqual(["t/c/"]);
    } finally {
      engine.dispose();
    }
  });
});
