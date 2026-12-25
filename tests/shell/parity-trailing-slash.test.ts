// `name/` and `name/.` ask for a directory, against the host tools through Bash. A command
// that drops the ending reads a file nobody named, and then writes or deletes by it.

import { describe, expect, it } from "vitest";

import { createFilesystem } from "../../packages/do/src/fs/filesystem.js";
import { createShell } from "../../packages/do/src/shell/index.js";
import { TestDatabase } from "../helpers/db.js";
import {
  agreeWithBash,
  compareWithBash,
  REAL_BASH,
  type ShellTree,
} from "../helpers/shell-parity.js";

const TREE: ShellTree = {
  g: "gee\n",
  out: "saved\n",
  "a/f": "keep\n",
  "a/p": "--- f\n+++ f\n@@ -1 +1 @@\n-keep\n+gone\n",
  "a/s/x": "ex\n",
  "a/d/k": "kay\n",
};

const LINKS = "ln -s a/s l; ln -s d a/link; ln -s f a/lf";
const STATE =
  "echo status $?; find . | sort; cat a/f a/p g out; [ -f new ] && cat new; readlink a/link a/lf";

/** Diagnostics may be worded differently; what is read and what is left may not. */
async function does(source: string): Promise<void> {
  agreeWithBash(
    await compareWithBash(`${LINKS}; { ${source}; } 2>/dev/null; ${STATE}`, { tree: TREE }),
  );
}

const FILES = ["a/f/", "a/f/.", "l/../f/", "l/../f/.", "l/../lf/"] as const;

describe.skipIf(!REAL_BASH)("a file is no directory", () => {
  it.each(
    FILES.flatMap((file) => [
      `cat ${file} g`,
      `cat < ${file}`,
      `head ${file}`,
      `tail ${file}`,
      `wc -l ${file}`,
      `sort ${file} -o out`,
      `uniq ${file} new`,
      `cut -c1 ${file}`,
      `grep k ${file} && rm g`,
      `sed s/k/K/ ${file}`,
      `sed -i s/k/K/ ${file}`,
      `awk '{print}' ${file}`,
      `cmp ${file} a/f`,
      `diff ${file} a/f`,
      `md5sum ${file}`,
      `[ -f ${file} ] && rm g`,
      `[ -e ${file} ] && rm g`,
      `[ -L ${file} ] && rm g`,
      `cp ${file} new`,
      `cp g ${file}`,
      `mv ${file} new`,
      `mv g ${file}`,
      `rm ${file}`,
      `rm -rf ${file}`,
      `ln ${file} new`,
      `ln -f g ${file}`,
      `touch ${file}`,
      `echo gone > ${file}`,
      `echo gone >> ${file}`,
      `echo gone | tee ${file}`,
      `chmod 600 ${file}`,
      `ls ${file}`,
      `find ${file} -delete`,
      `find a -newer ${file} -o -delete`,
      `patch ${file} a/p > /dev/null || [ -f a/f ]`,
      `patch -i ${file} g`,
      `stat -c %n ${file}`,
    ]),
  )("%s", async (source) => {
    await does(source);
  });

  it.each([
    "patch -i l/../p/ a/f",
    "patch a/f l/../p/ > /dev/null",
    "patch -o l/../f/ a/f a/p",
    "find l/../f -newer a/f/ -o -delete",
    "[ -f l/../f/ ] && rm l/../f",
    "cat l/../f/ && rm l/../f",
  ])("%s", async (source) => {
    await does(source);
  });
});

describe.skipIf(!REAL_BASH)("a link to a directory is one, and stays a link", () => {
  it.each([
    "find l/../link/ -delete",
    "find a/link/ -delete",
    "find a/link/. -delete",
    "find a/link/ -name k",
    "find a/link/ -name k -delete",
    "ls a/link/",
    "ls -d a/link/",
    "[ -L a/link/ ] && rm g",
    "[ -d a/link/ ] && rm g",
    "rmdir a/link/",
    "cp -r a/link/ new",
    "touch a/link/",
  ])("%s", async (source) => {
    await does(source);
  });
});

describe.skipIf(!REAL_BASH)("sed -i and patch put a new file in place", () => {
  it.each([
    "ln a/f h; sed -i s/keep/gone/ l/../f; cat h",
    "ln a/f h; sed -i s/keep/gone/ h a/f; cat h",
    "ln -s g lg; sed -i s/gee/gone/ lg; cat lg",
    "ln a/f h; chmod 640 h; sed -i s/keep/gone/ h; stat -c '%a %n' h a/f",
    "ln a/f h; patch a/f a/p; cat h",
    "ln a/f h; chmod 750 h; patch h a/p; stat -c '%a %n' h a/f",
    "ln a/f h; cd a; patch < p; cat ../h",
    "ln g a/f.rej; echo no > a/f; patch a/f a/p > /dev/null",
  ])("%s", async (source) => {
    await does(source);
  });
});

it("costs one more operation, and none without the ending", async () => {
  const fs = createFilesystem(new TestDatabase(), { now: () => 0 });
  fs.writeFiles([{ path: "/repo/d/f", bytes: new Uint8Array(1) }]);
  const shell = createShell({ fs, cwd: "/repo" });
  const plain = (await shell.run("cat d/f")).operations;
  expect((await shell.run("cat d/f/")).operations).toBeLessThanOrEqual(plain + 1);
});
