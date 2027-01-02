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
