// A command line path starts with the current folder, which Git compares as a name only.

import { describe, expect, it } from "vitest";
import { pathspecPath, resolvePathspec } from "../../packages/git/src/ops/worktree/worktree-io.js";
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
  [":f", "f"],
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
  const inputs = cwd === "*" || cwd === "a\\" || cwd === ":f" ? INPUTS.slice(0, 4) : INPUTS;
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

  // What `..` leaves is no name any more: this pattern reaches the sibling, and only there.
  it("takes a pattern beside the folder", async () => {
    const beside = pair[1].split("/").at(-1);
    await expectAgreement({
      start: "init",
      setup: setup(pair),
      ops: [["add"], ["reset"], ["restore"], ["checkout", "HEAD"]].map((argv) =>
        cli(...argv, "--", cwd.includes("/") ? `../../${beside}*/q/b*` : `../${beside}*/b*`),
      ),
    });
  });

  it.each(["local", "durable-object"] as const)("lists what Git lists, %s", async (engine) => {
    const world = await createWorld("init", engine);
    try {
      for (const op of setup(pair)) {
        await world.applyKompjutr(op);
        world.applyGit(op);
      }
      for (const op of [{ op: "addAll" }, { op: "commit", message: "two" }] satisfies Op[]) {
        await world.applyKompjutr(op);
        world.applyGit(op);
      }
      for (const op of setup(pair).filter((op) => op.op === "write")) {
        const edited: Op = { ...op, content: { text: "three\n" } };
        await world.applyKompjutr(edited);
        world.applyGit(edited);
      }
      const logs = [["log"], ["log", "-1"], ["log", "HEAD~1..HEAD"]].map(([name = "", ...rest]) => [
        name,
        "--format=%s",
        ...rest,
      ]);
      const reads = [["ls-files"], ["diff", "--name-only"], ["status", "--short"]];
      for (const argv of [
        ["ls-files"],
        ...logs.flatMap((log) =>
          [["a"], ["."], ["d"], ["nope", "b1"], ["nope"]].map((p) => [...log, "--", ...p]),
        ),
        ...reads.flatMap((r) => INPUTS.map((p) => [...r, "--", ...p])),
      ]) {
        const ours = await world.engine.git.runCli({ argv, cwd: `/${cwd}` });
        expect([argv, ours.stderr, ours.stdout.trim()]).toEqual([
          argv,
          "",
          world.mirror.git("-C", cwd, ...argv).trim(),
        ]);
      }
    } finally {
      await world.dispose();
    }
  });
});

// In Git `a/`, `a/.` and `.` name a directory or a submodule, never a file. Commands that
// write files must keep to it; for the others `a/` is `a`.
describe.each(["d", "[d]"])("a closing slash in the folder %s", (cwd) => {
  const cli = (folder: string, ...argv: string[]): Op => ({ op: "cli", cwd: folder, argv });
  const WRITERS = [["restore"], ["checkout", "HEAD"], ["restore", "--source=HEAD"]];
  const COMMANDS = [["add"], ["reset"], ...WRITERS];

  it.each(WRITERS)("selects no file, %s %s", async (...command) => {
    for (const path of ["a/", "a/.", "a/x/..", "gone/", "new/", "sub/", "sub/."]) {
      await expectAgreement({
        start: "init",
        setup: [
          write(`${cwd}/a`, "one\n"),
          write(`${cwd}/gone`, "one\n"),
          write(`${cwd}/sub/b`, "one\n"),
          { op: "addAll" },
          { op: "commit", message: "one" },
          write(`${cwd}/a`, "two\n"),
          write(`${cwd}/sub/b`, "two\n"),
          write(`${cwd}/new`, "new\n"),
          { op: "remove", path: `${cwd}/gone` },
        ],
        ops: [cli(cwd, ...command, "--", path), { op: "addAll" }, cli(cwd, ...command, "--", path)],
      });
    }
  });

  it.each(COMMANDS)("keeps a folder in a tracked file's place, %s %s", async (...command) => {
    for (const path of [".", "./", "x/.."]) {
      await expectAgreement({
        start: "init",
        setup: [
          write(cwd, "file\n"),
          write("t", "one\n"),
          { op: "addAll" },
          { op: "commit", message: "one" },
          { op: "remove", path: cwd },
          write(`${cwd}/new`, "new\n"),
        ],
        ops: [cli(cwd, ...command, "--", path)],
      });
    }
  });
});

describe("a closing slash on a submodule", () => {
  const cli = (...argv: string[]): Op => ({ op: "cli", cwd: "", argv });
  const MOVED = cli("checkout", "origin/feature", "--", "sub");

  it.each([
    [[MOVED], ["reset", "--", "sub/"]],
    [[], ["checkout", "origin/feature", "--", "sub/"]],
    [[], ["checkout", "origin/feature", "--", "dir/", "sub/."]],
    [[write("dir/x.txt", "edited\n")], ["restore", "--", "dir/", "sub/"]],
    [[], ["restore", "--source=HEAD", "--", "libs/dep/"]],
    [[], ["add", "--", "sub/"]],
  ] satisfies [Op[], string[]][])("selects it: %j %j", async (setup, argv) => {
    await expectAgreement({ start: "clone-gitlinks", setup, ops: [cli(...argv)] });
  });

  it.each(["local", "durable-object"] as const)("is read, %s", async (engine) => {
    const world = await createWorld("clone-gitlinks", engine);
    try {
      await world.applyKompjutr(MOVED);
      world.applyGit(MOVED);
      for (const argv of [
        ["status", "--porcelain", "--", "sub/"],
        ["log", "--format=%s", "--", "sub/"],
        ["ls-files", "--", "sub/"],
        ["ls-files", "--", "libs/dep/."],
      ]) {
        const ours = await world.engine.git.runCli({ argv, cwd: "/" });
        const theirs = world.mirror.git(...argv);
        expect(theirs).not.toBe("");
        expect([argv, ours.stdout.trimEnd()]).toEqual([argv, theirs]);
      }
    } finally {
      await world.dispose();
    }
  });
});

it("looks up a folder with a closing slash without a walk of the tree", async () => {
  const world = await createWorld("init", "durable-object");
  try {
    for (let at = 0; at < 300; at++) await world.applyKompjutr(write(`a/f${at}`, "one\n"));
    await world.applyKompjutr(write("z/f", "one\n"));
    await world.applyKompjutr({ op: "addAll" });
    await world.applyKompjutr({ op: "commit", message: "one" });
    const rows = async (path: string): Promise<number> => {
      await world.applyKompjutr(write("z/f", "two\n"));
      const before = world.engine.rowsReturned();
      await world.engine.git.runCli({ argv: ["checkout", "HEAD", "--", path], cwd: "/" });
      return world.engine.rowsReturned() - before;
    };
    await rows("z");
    expect(await rows("z/")).toBeLessThan((await rows("z")) + 20);
  } finally {
    await world.dispose();
  }
});

it("gives a caller's NUL no meaning", async () => {
  const world = await createWorld("init", "local");
  try {
    for (const op of setup(["[x]", "x"])) await world.applyKompjutr(op);
    const { git } = world.engine;
    const before = await git.status({ untrackedFiles: "all" });
    for (const path of ["\0" + "0\0", "\0" + "4\0[x]/b*"]) {
      await git.clean({ paths: [path] }).catch(() => {});
      for (const run of [
        () => git.checkout({ ref: "HEAD", paths: [path] }),
        () => git.rm({ paths: [path], force: true }),
        () => git.add({ paths: [path] }),
      ]) {
        await expect(run()).rejects.toThrow();
      }
      expect(await git.status({ untrackedFiles: "all" })).toEqual(before);
    }
  } finally {
    await world.dispose();
  }
});

// Git cannot run at the root of the filesystem, and its absolute paths are not ours.
it.each([
  ["/r", "/r/[x]", "b*", "[x]/b*", 4],
  ["/r", "/r/[x]", "../[x]/b*", "[x]/b*", 0],
  ["/r", "/r/[x]", "/r/[x]/b*", "[x]/b*", 0],
  ["/r", "/r/[x]/d", "../b*", "[x]/b*", 4],
  ["/r", "/r/[x]", "../../r/a", null, 0],
  ["/r", "/r", "../r/a", null, 0],
  ["/r", "/r", "/s/a", null, 0],
  ["/", "/[x]", "../../a", null, 0],
  ["/", "/[x]", "/../a", null, 0],
] as const)("in %s, %s resolves %s", (root, cwd, input, path, literalLength) => {
  const spec = resolvePathspec(root, cwd, input);
  expect(spec === null ? null : pathspecPath(spec)).toBe(path);
  expect(typeof spec === "object" ? (spec?.literalLength ?? 0) : 0).toBe(literalLength);
});
