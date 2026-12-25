// `rm` on operands that name a directory through `.` or `..`, against GNU `rm`.

import { describe, expect, it } from "vitest";

import { createFilesystem } from "../../packages/do/src/fs/filesystem.js";
import { createMountedFilesystem } from "../../packages/do/src/fs/mounted/view.js";
import type { Filesystem } from "../../packages/do/src/fs/types.js";
import { createShell } from "../../packages/do/src/shell/index.js";
import { TestDatabase } from "../helpers/db.js";
import { agreeWithBash, compareWithBash, REAL_BASH } from "../helpers/shell-parity.js";

describe.skipIf(!REAL_BASH)("rm refuses `.` and `..` as GNU rm does", () => {
  it.each([
    "cd d; rm -r .; echo $?; ls ..",
    "cd d; rm -rf .; echo $?; ls ..",
    "cd d; rm -r ..; echo $?; ls ..",
    "cd d/s; rm -rf ..; echo $?; ls",
    "rm -rf ./; echo $?; ls",
    "rm -r .//; echo $?; ls",
    "rm -rf ../; echo $?; ls",
    "rm -r d/.; echo $?; ls",
    "rm -r d//.//; echo $?; ls",
    "rm -r d/..; echo $?; ls",
    "rm -rf d/s/../; echo $?; ls",
    "ln -s d ld; rm -r ld/.; echo $?; ls d",
    "ln -s d/s sub; rm -r sub/..; echo $?; ls d",
    "ln -s d ld; cd ld; rm -rf ..; echo $?; ls",
    "rm -r . f; echo $?; ls",
    "rm -r d/. e; echo $?; ls",
    "find . -maxdepth 1 -exec rm -rf {} +; ls",
    "echo d/. | xargs rm -r; ls",
  ])("%j", async (source) => {
    agreeWithBash(
      await compareWithBash(source, {
        tree: { f: "f\n", "d/f": "f\n", "d/s/x": "x\n", "e/k": "" },
      }),
    );
  });

  it.each([
    "rm .; echo $?",
    "rm -f d/..; echo $?",
    "rm -r nope/.; echo $?; ls",
    "rm -rf nope/..; echo $?; ls",
    "rm -r f/.; echo $?; ls",
    "rm -rf f/..; echo $?; ls",
    'rm -r "$EMPTY"; echo $?; ls',
    'rm -rf "$EMPTY" f; echo $?; ls',
    "mkdir ... .hidden d/..a; rm -r ... .hidden d/..a; echo $?; ls . d",
    "rm -r ./d; echo $?; ls",
    "rm -r f/. f; echo $?; ls",
    "rm -r f/.///; echo $?; ls",
    `mkdir "a'b"; rm -r "a'b/."; echo $?; ls`,
    "rm -r e/; echo $?; ls",
    "rm -rf ./d/../e; echo $?; ls",
  ])("still tells what is there: %j", async (source) => {
    agreeWithBash(
      await compareWithBash(source, {
        tree: { f: "f\n", "d/f": "f\n", "d/s/x": "x\n", "e/k": "" },
        env: { EMPTY: "" },
      }),
    );
  });

  // Every operand is judged by what was there before the command. So the status and the
  // message may differ when an earlier one takes the directory away, what is left may not.
  it.each([
    "rm -rf d d/.",
    "rm -r d d/s/..",
    "rm -r d/s d/s/.. d/s/.",
    "cd d; rm -r ../e ../e/. .; cd ..",
    "ln -s d ld; rm -rf ld/s d/s/.",
    "ln -s d ld; rm -f ld ld/. f",
    "rm f f/. e/k",
    "ln -s loop loop; rm -rf loop/. f",
  ])("leaves what GNU rm leaves: %j", async (source) => {
    agreeWithBash(
      await compareWithBash(`{ ${source}; } 2>/dev/null; ls . d`, {
        tree: { f: "f\n", "d/f": "f\n", "d/s/x": "x\n", "e/k": "" },
      }),
    );
  });
});

/** What is left of `/repo/d/f` and `/repo/f` after `source`. */
async function left(fs: Filesystem, cwd: string, source: string): Promise<(string | number)[]> {
  const run = await createShell({ fs, cwd }).run(source);
  return [run.exitCode, ...["/repo/d/f", "/repo/f"].filter((path) => fs.exists(path))];
}

function seeded(): Filesystem {
  const fs = createFilesystem(new TestDatabase(), { now: () => 0 });
  fs.writeFiles(["/repo/d/f", "/repo/f"].map((path) => ({ path, bytes: new Uint8Array(1) })));
  return fs;
}

it.each([
  ["/repo", "rm -rf .. f"],
  ["/repo", "rm -rf nope/../.. f"],
  ["/", "rm -rf . repo/f"],
  ["/", "rm -rf '' repo/f"],
  ["/repo", "rm -r nope/. f"],
  ["/repo", "rm -f nope/.. f"],
  ["/repo", "rm f/.. f"],
])("rm removes nothing when one operand cannot be removed, in %s: %s", async (cwd, source) => {
  expect(await left(seeded(), cwd, source)).toEqual([1, "/repo/d/f", "/repo/f"]);
});

it.each(["rm -rf . f", "rm -rf d/.. f", "rm -rf ../ro/. f", "rm -rf .. f"])(
  "rm removes nothing beside a mount or a read-only directory: %s",
  async (source) => {
    const base = seeded();
    base.mkdir("/ro");
    const view = createMountedFilesystem(base, [
      { path: "/w/repo", source: "/repo", mode: "rw" },
      { path: "/w/ro", source: "/ro", mode: "ro" },
    ]);
    const run = await createShell({ fs: view, cwd: "/w/repo" }).run(source);
    expect([run.exitCode, base.exists("/repo/f")]).toEqual([1, true]);
  },
);

it("rm looks at an operand once, at one that ends in dots twice", async () => {
  const shell = createShell({ fs: seeded(), cwd: "/repo/d" });
  expect((await shell.run("rm -rf . ../d/. nope")).operations).toBe(5);
  // The refused operand is checked once more before the rest is removed.
  expect((await shell.run("rm -rf . f")).operations).toBe(5);
  expect((await shell.run("rm -rf ../f")).operations).toBe(2);
});
