// `sed` against GNU sed through Bash. Scripts, addresses, in-place edits,
// and GNU's `-e expression #N, char M:` diagnostics compare byte for byte;
// the hold space, branches, and file commands are refused locally.

import { describe, expect, it } from "vitest";

import { createFilesystem } from "../../packages/do/src/fs/filesystem.js";
import { bytesAsText, textAsBytes } from "../../packages/do/src/shell/exec/utf8.js";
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

describe.skipIf(!REAL_BASH)("sed keeps bytes that are not UTF-8", () => {
  it.each([
    "sed s/xx/yy/ cp1250",
    "sed -i s/kus/pes/ cp1250; cat cp1250",
    "sed -i 1d cp1250; cat cp1250",
    "sed -i s/nic/nic/ binary; cat binary",
    "sed s/a/b/ binary",
    "sed 's/k.n/X/' cp1250",
    "sed 's/k[^u]/X/g' cp1250",
    "sed 's/\\(k\\)\\(.*\\)/<\\2|\\1>/' cp1250",
    "sed 's/[a-z]*$/[&]/' cp1250",
    "sed -n '/k.n/p' cp1250",
    "sed 's/$/!/;a after' cp1250",
    "sed 's/x/y/' broken",
    "ln -s cp1250 l; sed -i s/kus/pes/ l; cat l cp1250",
    "sed s/kus/pes/ cp1250 > out; cat out",
    "printf 'a\\360\\237\\230\\200\\350b\\357\\277\\275' | sed 's/b/c/'",
  ])("%j", async (source) => {
    agreeWithBash(
      await compareWithBash(source, {
        tree: {
          // "kůň", "žlutý kus" in windows-1250.
          cp1250: Uint8Array.of(
            ...[0x6b, 0xf9, 0x6e, 0x0a, 0x9e, 0x6c, 0x75, 0x74, 0xfd, 0x20, 0x6b, 0x75, 0x73, 0x0a],
          ),
          binary: Uint8Array.from({ length: 512 }, (_, index) => index % 256),
          // Cut short, too long, a surrogate, past the last code point, a lone continuation.
          broken: Uint8Array.of(
            ...[0xe2, 0x82, 0x78, 0xc0, 0xaf, 0xed, 0xa0, 0x80, 0xf4, 0x90, 0x80, 0x80, 0xbf, 0xf0],
          ),
        },
      }),
    );
  });

  // An escape that JavaScript refuses in a Unicode pattern must not halve a character.
  it.each([
    "LC_ALL=C.UTF-8 sed 's/.\\-//' emoji",
    "LC_ALL=C.UTF-8 sed '2s/\\-.//' emoji",
    "LC_ALL=C.UTF-8 sed -n 's/.\\-//; /^../=' emoji",
    "LC_ALL=C.UTF-8 sed -E 's/(.)(.)\\-/\\2\\1/' emoji",
    "LC_ALL=C.UTF-8 sed -E '2s/[^\\-]\\ ?/<&>/g' emoji",
  ])("%j on characters above U+FFFF", async (source) => {
    agreeWithBash(
      await compareWithBash(source, {
        tree: {
          // "💡-", a byte that is not UTF-8, and "-💡".
          emoji: Uint8Array.of(
            ...[0xf0, 0x9f, 0x92, 0xa1, 0x2d, 0xff, 0x0a, 0x2d, 0xf0, 0x9f, 0x92, 0xa1],
          ),
        },
      }),
    );
  });

  it("brings back every byte sequence", () => {
    let seed = 7;
    const next = (): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed >>> 16;
    };
    // Mostly lead and continuation bytes, so that whole and cut sequences meet.
    const likely = [0x41, 0x80, 0xbf, 0xc3, 0xe0, 0xa0, 0xed, 0xef, 0xbd, 0xf0, 0x90, 0xf4, 0x8f];
    for (let round = 0; round < 5_000; round++) {
      const bytes = Uint8Array.from({ length: next() % 12 }, () =>
        next() % 4 === 0 ? next() % 256 : (likely[next() % likely.length] ?? 0),
      );
      expect(textAsBytes(bytesAsText(bytes))).toEqual(bytes);
    }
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
});
