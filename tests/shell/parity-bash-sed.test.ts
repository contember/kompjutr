// `sed` against GNU sed through Bash. Scripts, addresses, in-place edits,
// and GNU's `-e expression #N, char M:` diagnostics compare byte for byte;
// the hold space, branches, and file commands are refused locally.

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
  "f.txt": "one\ntwo\nthree\nfour\n",
  "nonl.txt": "x\nlast",
  "p.txt": "a/b/c\n",
  "tab.txt": "a\tb\n",
};

describe("the sed parity suite has something to compare against", () => {
  it("found GNU bash", () => {
    expect(REAL_BASH).toBe(true);
  });
});

describe.skipIf(!REAL_BASH)("sed matches GNU sed", () => {
  async function compare(source: string): Promise<void> {
    agreeWithBash(await compareWithBash(source, { tree: TREE }));
  }

  it.each([
    "sed 's/o/0/' f.txt",
    "sed 's/o/0/g' f.txt",
    "sed 's/\\(o\\)\\(n\\)/\\2\\1/' f.txt",
    "sed -E 's/(o)(n)/\\2\\1/' f.txt",
    "sed -r 's/o+/0/' f.txt",
    "sed 's/o/[&]/g' f.txt",
    "sed 's#/#|#g' p.txt",
    "sed 's/\\//-/2' p.txt",
    "sed 's/[a-z]/X/2g' p.txt",
    "printf 'aaa\\n' | sed 's/a/b/3'",
    "sed -n 's/one/ONE/p' f.txt",
    "sed 's/ONE/x/I' f.txt",
    "sed 's/\\t/T/' tab.txt",
    "sed 's/a/\\n/' tab.txt",
    "printf 'a\\nb\\n' | sed 's/a/A/'",
  ])("substitutes: %j", async (source) => {
    await compare(source);
  });

  it.each([
    "sed -n 2,3p f.txt",
    "sed 2p f.txt",
    "sed 2d f.txt",
    "sed '2,3d' f.txt",
    "sed '$d' f.txt",
    "sed -n '$p' f.txt",
    "sed '/two/d' f.txt",
    "sed -n '/one/,/three/p' f.txt",
    "sed '/one/,+1d' f.txt",
    "sed -n '/t/,+1p' f.txt",
    "sed '/two/,$d' f.txt",
    "sed '2!d' f.txt",
    "sed '2,4!d' f.txt",
    "sed '2,1p' f.txt",
    "sed '0,/o/s/o/0/' f.txt",
    "sed '0,/one/d' f.txt",
  ])("selects lines by address: %j", async (source) => {
    await compare(source);
  });

  it.each([
    "sed 's/o/0/;s/t/T/' f.txt",
    "sed -e 's/o/0/' -e 's/t/T/' f.txt",
    "sed -n '/two/{p;q}' f.txt",
    "sed '2{s/t/T/;s/w/W/}' f.txt",
    "sed -n '1,3{/two/!p}' f.txt",
    "sed 2q f.txt",
    "sed 3q5 f.txt",
    "sed '1i header' f.txt",
    "sed '$a footer' f.txt",
    "sed '2c changed' f.txt",
    "sed '2,3c changed' f.txt",
    "sed = f.txt",
    "sed -n '$=' f.txt",
  ])("runs command lists: %j", async (source) => {
    await compare(source);
  });

  it.each([
    "sed 's/x/y/' nonl.txt",
    "sed p nonl.txt",
    "sed '$a tail' nonl.txt",
    "sed -n '$p' nonl.txt",
  ])("keeps a missing final newline: %j", async (source) => {
    await compare(source);
  });

  it.each([
    "sed -i 's/o/0/g' f.txt; cat f.txt",
    "sed -i '2d' f.txt nonl.txt; cat f.txt nonl.txt",
    "sed -n -i '1p' f.txt; cat f.txt",
    "sed -i '$d' f.txt; cat f.txt",
  ])("edits in place: %j", async (source) => {
    await compare(source);
  });

  // Windows-1250, one line of UTF-8, and no final newline.
  const LEGACY = Uint8Array.from([
    ...[0x70, 0xf8, 0xed, 0x6b, 0x6f, 0x70, 0x20, 0xe8, 0x20, 0xc8, 0x0a],
    ...[0x6f, 0x6e, 0x65, 0x20, 0xc4, 0x8d, 0x0a],
    ...[0xe8, 0xa0, 0x5f, 0x4b, 0x00, 0xff, 0x0d, 0x0a],
    ...[0xf0, 0x9f, 0x92, 0x20, 0xef, 0xbf, 0xbd, 0x2d, 0xe8],
  ]);

  it.each([
    "sed -i 's/one/two/' l.txt; cat l.txt",
    "sed -i 's/kop/KOP/' l.txt; cat l.txt",
    "sed 's/nothing/x/' l.txt > out; cat out",
    "cat l.txt | sed -n 'p;$='",
    "sed '1s/ .*/&&/' l.txt",
    "sed '1s/p\\(..\\)k/[\\1]/' l.txt",
    "sed '1s/p...k/x/' l.txt",
    "sed -E '1s/[^ -~]+/<&>/g' l.txt",
    "sed '1s/k/č💡/' l.txt",
    "sed -E 's/\\xe8|č/X/g' l.txt",
    "sed '1s/[\\xe0-\\xff]/X/g' l.txt",
    "sed '1s/\\xe8/X/I' l.txt",
    "sed '/\\xf8/d' l.txt",
    "sed '3s/\\s/X/g;3s/\\w/W/g' l.txt",
    "sed '3s/[[:space:]]/X/;3s/[^[:alpha:]]/Y/g' l.txt",
    "sed '3s/K.*/x/' l.txt",
    "sed '4s/.\\-//' l.txt",
    "sed '4s/\\-./x/;4a č' l.txt",
    "sed '4s/�/x/;4s/^.//' l.txt",
    "sed '1s/ /\\n/;1s/$/|/' l.txt",
    "sed '1s/k*/x/g;3s/[^_]*/x/2' l.txt",
    "sed -i '1s/\\xe8/\\xc8/' l.txt; cat l.txt",
    "sed '1sxkxb\\x41x;1sapab\\aa;1srprb\\rr' l.txt",
    "sed '1s/\\d232/[\\d200\\o350\\x41\\x26\\x5c1\\d38\\r\\a\\f\\v\\cA\\c\\\\]/' l.txt",
    "sed '1s/[\\o350\\d200]/&\\xg\\d/g;1s/\\d112/X/;3s/\\r/R/;3s/[\\r\\x4b]/K/' l.txt",
  ])("edits a line that is not UTF-8 byte by byte: %j", async (source) => {
    agreeWithBash(await compareWithBash(source, { tree: { "l.txt": LEGACY } }));
  });

  it("reads a character split between two chunks as text", async () => {
    const long = new Uint8Array(600 * 1024).fill(0x61);
    long.set([0xc4, 0x8d], 512 * 1024 - 1);
    long.set([0xe8], long.length - 1);
    const tree = { "bytes.txt": long, "text.txt": long.slice(0, -1) };
    for (const name of Object.keys(tree)) {
      agreeWithBash(await compareWithBash(`sed 's/č/x/;s/a.$/b/' ${name}`, { tree }));
    }
  });

  it.each([
    "sed 's/o/0/' f.txt missing",
    "sed 'k' f.txt",
    "sed 's/a/b' f.txt",
    "sed 's/a/b/z' f.txt",
    "sed '{p' f.txt",
    "sed 'p}' f.txt",
    "sed 0p f.txt",
    "sed 's/a/b/0' f.txt",
  ])("reports GNU diagnostics: %j", async (source) => {
    await compare(source);
  });
});

describe("sed refusals", () => {
  const encoder = new TextEncoder();

  it.each([
    ["h", "the hold space is not supported"],
    ["b end", "branches and labels are not supported"],
    ["w out.txt", "file commands are not supported"],
    ["y/a/b/", "`y' is not supported"],
    ["N", "`N' is not supported"],
  ])("refuses %j by name", async (script, message) => {
    const fs = createFilesystem(new TestDatabase(), { now: () => 0 });
    fs.writeFiles([{ path: "/repo/f.txt", bytes: encoder.encode("one\n") }]);
    const run = await createShell({ fs, cwd: "/repo" }).run(`sed '${script}' f.txt`);
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toBe(`sed: -e expression #1, char 1: ${message}\n`);
  });

  it("leaves a file unchanged when its in-place script quits early", async () => {
    const fs = createFilesystem(new TestDatabase(), { now: () => 0 });
    fs.writeFiles([{ path: "/repo/f.txt", bytes: encoder.encode("one\ntwo\n") }]);
    const shell = createShell({ fs, cwd: "/repo" });
    await shell.run("sed -i 1q f.txt");
    expect((await shell.run("cat f.txt")).stdout).toBe("one\n");
  });

  // GNU sed refuses the first class as a reversed range; here it always meant `\d`, `-`, `a`, `-`, `z`.
  it("keeps what a pattern means on UTF-8 text", async () => {
    const fs = createFilesystem(new TestDatabase(), { now: () => 0 });
    fs.writeFiles([{ path: "/repo/f.txt", bytes: encoder.encode("[abc-z9A\n💡-é\n") }]);
    const shell = createShell({ fs, cwd: "/repo" });
    expect((await shell.run("sed 's/[\\d-a-z]/X/g' f.txt")).stdout).toBe("[XbcXXXA\n💡Xé\n");
    expect((await shell.run("sed 's/^./X/' f.txt")).stdout).toBe("Xabc-z9A\nX-é\n");
  });

  it("fails without a write when a pattern has no form for bytes", async () => {
    const bytes = Uint8Array.from([0x61, 0x0a, 0x61, 0xe8, 0x0a]);
    const fs = createFilesystem(new TestDatabase(), { now: () => 0 });
    fs.writeFiles([{ path: "/repo/f.txt", bytes }]);
    const shell = createShell({ fs, cwd: "/repo" });
    for (const flag of ["-i", ""]) {
      const run = await shell.run(`sed ${flag} 's/[\\xe0-é]*a/X/' f.txt`);
      expect(run.exitCode).toBe(1);
      expect(run.stderr).toMatch(
        /^sed: -e expression #1, char \d+: no form of \/\[\\xe0-é]\*a\/ for a line/,
      );
    }
    expect(fs.readFile("/repo/f.txt")).toEqual(bytes);
  });
});
