// What `rm` and `clean` must not reach: files behind a symlink that stands for a tracked
// directory, and a nested repository inside an untracked one.

import { describe, expect, it } from "vitest";
import { createEngine } from "../helpers/differential/engine.js";
import type { Op } from "../helpers/differential/ops.js";
import { expectAgreement } from "../helpers/differential/run.js";

const write = (path: string, text: string): Op => ({ op: "write", path, content: { text } });
const TRACKED: Op[] = [
  write("a/b/c.txt", "c\n"),
  write("keep.txt", "keep\n"),
  { op: "addAll" },
  { op: "commit", message: "one" },
  { op: "remove", path: "a/b/c.txt" },
  { op: "remove", path: "a/b" },
  { op: "remove", path: "a" },
];
const IN_PLACE: Record<string, Op[]> = {
  "a symlink": [write("other/b/user.txt", "mine\n"), { op: "symlink", path: "a", target: "other" }],
  "a file": [write("a", "mine\n")],
};

describe("removal", () => {
  it.each(Object.entries(IN_PLACE))("rm below %s in a directory's place", async (_name, ops) => {
    for (const force of [false, true]) {
      await expectAgreement({
        start: "init",
        ops: [...TRACKED, ...ops, { op: "rm", paths: ["a/b/c.txt"], force }],
      });
    }
  });

  it.each(["local", "durable-object"] as const)(
    "clean goes around a nested repository, %s",
    async (kind) => {
      const engine = createEngine(kind);
      try {
        await engine.git.init();
        await engine.git.init({ dir: "/work/deep/nested" });
        engine.write("work/deep/nested/file", Buffer.from("theirs\n"), false);
        engine.write("work/deep/mine", Buffer.from("x\n"), false);
        engine.write("work/mine", Buffer.from("x\n"), false);
        expect(await engine.git.clean({ directories: true })).toEqual([
          "work/deep/mine",
          "work/mine",
        ]);
        const left = engine.read().filter((entry) => entry.type === "file");
        expect(left.map((entry) => entry.path)).toEqual(["work/deep/nested/file"]);
      } finally {
        engine.dispose();
      }
    },
  );
});
