// A leading U+FEFF is three ordinary bytes to Bash and coreutils; every caller
// of the shell's shared decoder keeps them.

import { describe, expect, it } from "vitest";
import { createFilesystem } from "../../packages/do/src/fs/filesystem.js";
import { createShell } from "../../packages/do/src/shell/index.js";
import { TestDatabase } from "../helpers/db.js";
import { agreeWithBash, compareWithBash, REAL_BASH } from "../helpers/shell-parity.js";

const BOM = "\\357\\273\\277";

describe("run() keeps a leading U+FEFF", () => {
  it("decodes stdout and stderr without dropping it", async () => {
    const fs = createFilesystem(new TestDatabase(), { now: () => 0 });
    const shell = createShell({ fs, cwd: "/" });
    const run = await shell.run(`printf '${BOM}out'; printf '${BOM}err' >&2`);
    expect(run).toMatchObject({ stdout: "﻿out", stderr: "﻿err", exitCode: 0 });
  });
});

describe.skipIf(!REAL_BASH)("commands decoding their input keep a leading U+FEFF", () => {
  it.each([
    `printf '${BOM}abc\\n' | sed s/a/b/`,
    `printf '${BOM}abc\\n' | xargs echo`,
    `printf '${BOM}abc\\n' | xargs -0 echo`,
    // GNU xargs splits on blanks and newlines, not on every Unicode space.
    "printf 'a\\vb\\rc\\fd\\302\\240e f\\tg\\n' | xargs printf '[%s]'",
    `printf '${BOM}abc\\n' | wc -m`,
    `printf '${BOM}abc\\n' | grep abc`,
    `printf '${BOM}abc\\n' > f; grep -H abc f`,
    `printf 'abc\\n' > f; sha256sum f > s; printf '${BOM}' | cat - s > s2; sha256sum -c s2; echo $?`,
  ])("%j", async (source) => {
    agreeWithBash(await compareWithBash(source));
  });
});

describe.skipIf(!REAL_BASH)("rg drops a leading BOM from stdin, as ripgrep does", () => {
  it.each([
    `printf '${BOM}abc\\n' | rg abc`,
    `printf '${BOM}abc\\nabc\\n' | rg -c '^abc'`,
    `printf 'x\\n${BOM}abc\\n' | rg -c '^abc'; echo $?`,
    `printf '${BOM}\\n' | rg -n '^$'`,
    `printf '${BOM}' | rg ''; echo $?`,
    `printf '\\357\\273' | rg -c ''`,
  ])("%j", async (source) => {
    agreeWithBash(await compareWithBash(source));
  });
});
