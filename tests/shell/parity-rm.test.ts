// `rm` on operands that name a directory through `.` or `..`, against GNU `rm`.

import { describe, expect, it } from "vitest";

import { createFilesystem } from "../../packages/do/src/fs/filesystem.js";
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
    "rm -rf .. e; echo $?; ls",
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
    "rm -rf d d/.; echo $?; ls",
    "rm -r d d/s/..; echo $?; ls",
    "rm -r d/s d/s/.. d/s/.; echo $?; ls d",
    "cd d; rm -r ../e ../e/. .; echo $?; ls ..",
    "ln -s d ld; rm -rf ld/s d/s/.; echo $?; ls d",
    "ln -s d ld; rm -r d/s ld/s/.; echo $?; ls d",
    "rm -r nope/. f; echo $?; ls",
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
});

it("rm looks at each operand once", async () => {
  const fs = createFilesystem(new TestDatabase(), { now: () => 0 });
  fs.writeFiles([{ path: "/repo/d/f", bytes: new Uint8Array(1) }]);
  const shell = createShell({ fs, cwd: "/repo" });
  expect((await shell.run("rm -rf . d/.. nope")).operations).toBe(3);
  expect((await shell.run("rm -rf d")).operations).toBe(2);
});
