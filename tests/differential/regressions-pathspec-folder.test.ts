// A command line path starts with the current folder, which Git compares as a name only.

import { describe, expect, it } from "vitest";
import type { Op } from "../helpers/differential/ops.js";
import { expectAgreement } from "../helpers/differential/run.js";
import { createWorld } from "../helpers/differential/world.js";

const write = (path: string, text: string): Op => ({ op: "write", path, content: { text } });
// Each folder as a pattern also matches the sibling beside it.
const FOLDERS: [folder: string, sibling: string][] = [
  ["[x]", "x"],
  ["*", "y"],
  ["p/[slug]/q", "p/s/q"],
  ["a\\", "a"],
  ["c[x", "cx"],
];
const NAMES = ["a", "b1", "b2", "d/in", "[s].ts", "s.ts", "[d]/in", "b?/in"];
const INPUTS = [
  ["a"],
  ["a", "b1"],
  ["a", "b*"],
  ["b*"],
  ["."],
  ["d", "b2"],
  ["d/"],
  ["[s].ts"],
  ["[d]"],
  ["b?"],
  ["d/../b1"],
  ["./b1", "*.ts"],
  ["a", "nope*"],
];

function setup([folder, sibling]: [string, string]): Op[] {
  const paths = [folder, sibling].flatMap((root) => NAMES.map((name) => `${root}/${name}`));
  return [
    ...paths.map((path) => write(path, "one\n")),
    { op: "addAll" },
    { op: "commit", message: "one" },
    ...paths.map((path) => write(path, "two\n")),
    ...[folder, sibling].map((root) => write(`${root}/b3`, "new\n")),
  ];
}

describe.each(FOLDERS)("in the folder %s beside %s", (...pair) => {
  const cwd = pair[0];
  const cli = (...argv: string[]): Op => ({ op: "cli", cwd, argv });
  const inputs = cwd === "*" || cwd === "a\\" ? INPUTS.slice(0, 4) : INPUTS;
  it.each(inputs.map((paths) => [paths.join(" "), paths] as const))("%s", async (_name, paths) => {
    await expectAgreement({
      start: "init",
      setup: setup(pair),
      ops: [
        cli("add", "--", ...paths),
        { op: "addAll" },
        cli("reset", "--", ...paths),
        cli("restore", "--", ...paths),
        // What it may take is at HEAD by now; what it must leave is edited and staged.
        cli("checkout", "HEAD", "--", ...paths),
      ],
    });
  });

  it("refuses a path above the repository", async () => {
    const up = `${cwd.replace(/[^/]+/g, "..")}/..`;
    await expectAgreement({
      start: "init",
      setup: setup(pair),
      ops: [["add"], ["reset"], ["restore"], ["checkout", "HEAD"]].flatMap((argv) =>
        [up, `${up}/*`].map((path) => cli(...argv, "--", "a", path)),
      ),
    });
  });

  it.each([
    ["a", "b*"],
    ["d", "[s].ts"],
  ])("checks out %s and %s", async (...paths) => {
    for (const command of [
      ["checkout", "HEAD"],
      ["restore", "--source=HEAD"],
    ])
      await expectAgreement({
        start: "init",
        setup: setup(pair),
        ops: [cli(...command, "--", ...paths)],
      });
  });

  it("lists what Git lists", async () => {
    const world = await createWorld("init", "local");
    try {
      for (const op of setup(pair)) {
        await world.applyKompjutr(op);
        world.applyGit(op);
      }
      const reads = [["ls-files"], ["diff", "--name-only"], ["status", "--short"]];
      for (const argv of [
        ["ls-files"],
        ...reads.flatMap((r) => INPUTS.map((p) => [...r, "--", ...p])),
      ]) {
        const ours = await world.engine.git.runCli({ argv, cwd: `/${cwd}` });
        expect([argv, ours.stdout.trim()]).toEqual([
          argv,
          world.mirror.git("-C", cwd, ...argv).trim(),
        ]);
      }
    } finally {
      await world.dispose();
    }
  });
});
