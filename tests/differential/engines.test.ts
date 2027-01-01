// The harness itself: an edit means the same on both compositions as on git's disk.

import { expect, it } from "vitest";
import { createEngine } from "../helpers/differential/engine.js";
import { expectAgreement } from "../helpers/differential/run.js";

it("treats a path below a file or a looping symlink as missing", async () => {
  await expectAgreement({
    start: "init",
    ops: [
      { op: "write", path: "x", content: { text: "x\n" } },
      { op: "remove", path: "x/y" },
      { op: "symlink", path: "x", target: "x" },
      { op: "remove", path: "x/y" },
      { op: "write", path: "x/y", content: { text: "y\n" } },
      { op: "addAll" },
    ],
  });
});

it("compares without resealing the index tracker", async () => {
  const engine = createEngine("durable-object");
  try {
    await engine.git.init();
    engine.write("a.txt", Buffer.from("a\n"), false);
    await engine.git.add({ paths: [], all: true });
    await engine.git.commit({ message: "one" });
    await engine.git.status();
    engine.write("a.txt", Buffer.from("a\n"), false);
    const marks = (): unknown[] => engine.database.all("SELECT path, flags FROM git_index_dirty");
    const before = marks();
    expect(before).not.toEqual([]);
    await engine.observe(() => engine.git.status());
    expect(marks()).toEqual(before);
    await engine.git.status();
    expect(marks()).toEqual([]);
  } finally {
    engine.dispose();
  }
});
