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

it("does not move a file below a file or a dangling symlink", async () => {
  await expectAgreement({
    start: "init",
    ops: [
      { op: "write", path: "a", content: { text: "a\n" } },
      { op: "symlink", path: "x", target: "missing" },
      { op: "write", path: "f", content: { text: "f\n" } },
      { op: "addAll" },
      { op: "mv", from: "a", to: "x/a" },
      { op: "mv", from: "a", to: "f/a" },
    ],
  });
});

it("compares without resealing the index tracker", async () => {
  const engine = createEngine("durable-object");
  try {
    const tracker = (): unknown[][] => [
      engine.database.all("SELECT * FROM git_index_state"),
      engine.database.all("SELECT * FROM git_index_dirty ORDER BY path"),
    ];
    const keepsTracker = async (): Promise<void> => {
      const before = tracker();
      await engine.observe(() => engine.git.status());
      expect(tracker()).toEqual(before);
      // Without `observe` the same status changes it, so the check above can fail.
      await engine.git.status();
      expect(tracker()).not.toEqual(before);
    };
    await engine.git.init();
    await keepsTracker();
    engine.write("a.txt", Buffer.from("a\n"), false);
    await engine.git.add({ paths: [], all: true });
    await engine.git.commit({ message: "one" });
    await engine.git.status();
    engine.write("a.txt", Buffer.from("a\n"), false);
    await keepsTracker();
  } finally {
    engine.dispose();
  }
});
