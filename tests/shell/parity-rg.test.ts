// `rg` against real ripgrep, one case per shipped flag.
//
// rg is not an alias for `grep` and this suite is where that stops being an
// assertion in a comment. The divergences in docs/archive/plans/shell.md §5.1 are
// each pinned here as a *difference from grep's answer on the same corpus*,
// so aliasing the two would fail loudly rather than quietly returning the
// wrong set of files.
import { afterAll, describe, expect, it } from "vitest";
import { agree, lines, ParityFixture, REAL_RG } from "../helpers/parity.js";
import { agreeWithBash, compareWithBash, REAL_BASH } from "../helpers/shell-parity.js";

/** `text` as a UTF-16 file: a byte order mark, then two bytes per code unit. */
function utf16(text: string, order: "le" | "be"): Uint8Array {
  const bytes = new Uint8Array(2 + text.length * 2);
  const view = new DataView(bytes.buffer);
  view.setUint16(0, 0xfeff, order === "le");
  for (let index = 0; index < text.length; index++) {
    view.setUint16(2 + index * 2, text.charCodeAt(index), order === "le");
  }
  return bytes;
}

const CORPUS = {
  "a.ts": "one\nNEEDLE here\ntwo\n",
  "b.ts": "nothing to see\n",
  "sub/c.ts": "NEEDLE\nNEEDLE twice\n",
  "sub/deep/d.md": "a NEEDLE inside markdown\n",
  "upper.ts": "needle in lower case\n",
  "word.ts": "NEEDLES plural\nNEEDLE alone\n",
  "dotted.ts": "NEED.E has a literal dot\n",
  "ctx.txt": "l1\nl2\nHIT one\nl4\nl5\nl6\nl7\nHIT two\nl9\n",
  "adj.txt": "a\nHIT\nHIT\nb\n",
  ".hidden.ts": "NEEDLE in a dotfile\n",
  "bom.txt": "\uFEFFZQBOM first\nZQBOM second\n",
  "bin.dat": new Uint8Array([78, 69, 69, 68, 76, 69, 0, 116, 97, 105, 108, 10]),
};
const fixture = REAL_RG ? new ParityFixture(CORPUS) : null;
const ESCAPES = {
  "t.txt":
    "abc\nxbc\nABC\n\u{1F600}bc\nq\uFEFFabc\nx{61}bc\n\u00E9\n\u00C9\n" +
    `${"x".repeat(61)}bc\nU00000061bc\nu{61}bc\na-b\n`,
};
const escapes = REAL_RG ? new ParityFixture(ESCAPES) : null;
const WIDE = "NEEDLE one\nother\nNEEDLE \u00E9\u{1F600}\nlast";
// Past one read, so ripgrep prints the first match before it sees the NUL.
const LATE_NUL = `NEEDLE\n${"zz\n".repeat(3_000)}\0\nNEEDLE\n`;
const UTF16 = {
  "a.txt": "NEEDLE in UTF-8\n",
  "be.txt": utf16(WIDE, "be"),
  "bom-only.txt": utf16("", "le"),
  "han.txt": utf16("\u6162\u6364\n", "le"),
  "le.txt": utf16(WIDE, "le"),
  "lone.txt": utf16("NEEDLE \uD800x\n", "le"),
  "none.txt": utf16("other\n", "le"),
  "odd.txt": new Uint8Array([...utf16("NEEDLE\nq", "le"), 0x61]),
  "twice.txt": utf16("\uFEFFNEEDLE\n", "le"),
  "z.txt": "NEEDLE after them\n",
};
const wide = REAL_RG ? new ParityFixture(UTF16) : null;
const NULS = {
  "early.txt": utf16("NEEDLE\n\0zz\nNEEDLE\n", "le"),
  "late.txt": utf16(LATE_NUL, "le"),
  // The NUL is the last character ripgrep's first read takes in, and the first it does not.
  "in.txt": utf16(`NEEDLE\n${"z".repeat(4_088)}\0\n`, "be"),
  "out.txt": utf16(`NEEDLE\n${"z".repeat(4_089)}\0\n`, "be"),
};
// The second read takes in both the second match and the NUL.
const LATER_NUL = `NEEDLE 1\n${"zz\n".repeat(4_000)}NEEDLE 2\n${"zz\n".repeat(4_000)}\0\n`;
// It ends after the second match, so ripgrep prints that one too.
const SPLIT_NUL = `NEEDLE 1\n${"zz\n".repeat(4_000)}NEEDLE 2\n${"zz\n".repeat(21_000)}\0\nNEEDLE\n`;
const nuls = REAL_RG ? new ParityFixture(NULS) : null;
afterAll(() => {
  for (const each of [fixture, escapes, wide, nuls]) each?.cleanup();
});
describe("the parity suite has something to compare against", () => {
  it("found ripgrep", () => {
    expect(REAL_RG).toBe(true);
  });
});
describe.skipIf(!REAL_RG)("rg matches ripgrep", () => {
  function compare(...argv: string[]): ReturnType<ParityFixture["compare"]> {
    if (fixture === null) throw new Error("no fixture");
    return fixture.compare("rg", ...argv);
  }
  describe("the defaults that differ from grep", () => {
    it("searches recursively with no -r", async () => {
      agree(await compare("-l", "NEEDLE", "{root}"));
    });
    it("skips dotfiles", async () => {
      const parity = await compare("-l", "NEEDLE", "{root}");
      agree(parity);
      expect(lines(parity.ours.stdout)).not.toContain("/repo/.hidden.ts");
    });
    it("--hidden brings them back", async () => {
      const parity = await compare("--hidden", "-l", "NEEDLE", "{root}");
      agree(parity);
      expect(lines(parity.ours.stdout)).toContain("/repo/.hidden.ts");
    });
    it("is ERE, so + is an operator with no -E", async () => {
      agree(await compare("-l", "NEEDLE+", "{root}"));
    });
    it("-c lists only files that matched, where grep prints zeros", async () => {
      const parity = await compare("-c", "NEEDLE", "{root}");
      agree(parity);
      expect(parity.ours.stdout).not.toContain(":0");
    });
  });
  describe("selecting what to search", () => {
    it("-g", async () => {
      agree(await compare("-l", "-g", "*.ts", "NEEDLE", "{root}"));
    });
    it("-g with a ! prefix excludes", async () => {
      agree(await compare("-l", "-g", "!*.md", "NEEDLE", "{root}"));
    });
    it("-g has no [:class:] names, unlike grep --include", async () => {
      agree(await compare("-l", "-g", "*[[:lower:]]*", "NEEDLE", "{root}"));
    });
    it("-g refuses a reversed range", async () => {
      const parity = await compare("-l", "-g", "[z-a]*", "NEEDLE", "{root}");
      agree(parity);
      expect(parity.ours.stderr).toBe(parity.real.stderr);
    });
    it.each(["[\\]*", "[a\\]*", "[!\\]*"])(
      "-g takes a backslash in a class as itself: %j",
      async (glob) => {
        agree(await compare("-l", "-g", glob, "NEEDLE", "{root}"));
      },
    );
    it.each(["[", "a[", "[!]", "*["])("-g refuses the unclosed class %j", async (glob) => {
      const parity = await compare("-l", "-g", glob, "NEEDLE", "{root}");
      agree(parity);
      expect(parity.ours.stderr).toBe(parity.real.stderr);
    });
    it("--glob", async () => {
      agree(await compare("-l", "--glob=*.md", "NEEDLE", "{root}"));
    });
    it("-t", async () => {
      agree(await compare("-l", "-t", "ts", "NEEDLE", "{root}"));
    });
    it("--type", async () => {
      agree(await compare("-l", "--type=md", "NEEDLE", "{root}"));
    });
    it("one explicit file gets no name prefix", async () => {
      agree(await compare("NEEDLE", "{root}/a.ts"));
    });
  });
  describe("what to print", () => {
    it("-n", async () => {
      agree(await compare("-n", "NEEDLE", "{root}/sub/c.ts"));
    });
    it("-N", async () => {
      agree(await compare("-N", "NEEDLE", "{root}/sub/c.ts"));
    });
    it("-l", async () => {
      agree(await compare("-l", "NEEDLE", "{root}"));
    });
    it("--files-with-matches", async () => {
      agree(await compare("--files-with-matches", "NEEDLE", "{root}"));
    });
    it("--no-filename", async () => {
      agree(await compare("--no-filename", "NEEDLE", "{root}"));
    });
    it("--with-filename", async () => {
      agree(await compare("--with-filename", "NEEDLE", "{root}/a.ts"));
    });
    it("--no-heading is already the piped shape", async () => {
      agree(await compare("--no-heading", "-n", "NEEDLE", "{root}/a.ts"));
    });
  });
  describe("what counts as a match", () => {
    it("-i", async () => {
      agree(await compare("-i", "-l", "needle", "{root}"));
    });
    it("-S is insensitive on a lowercase pattern", async () => {
      agree(await compare("-S", "-l", "needle", "{root}"));
    });
    it("-S is sensitive once the pattern carries an uppercase letter", async () => {
      agree(await compare("-S", "-l", "Needle", "{root}"));
    });
    it("-s forces sensitivity back on", async () => {
      agree(await compare("-s", "-l", "needle", "{root}"));
    });
    it("-v", async () => {
      agree(await compare("-v", "NEEDLE", "{root}/a.ts"));
    });
    it("-F", async () => {
      agree(await compare("-F", "-l", "NEED.E", "{root}"));
    });
    it("-w", async () => {
      agree(await compare("-w", "NEEDLE", "{root}/word.ts"));
    });
    it("-x", async () => {
      agree(await compare("-x", "NEEDLE", "{root}/sub/c.ts"));
    });
    it("-e", async () => {
      agree(await compare("-e", "NEEDLE", "{root}/a.ts"));
    });
    it("ORs repeated -e patterns", async () => {
      agree(await compare("-e", "NEEDLE", "-e", "plain", "{root}/a.ts"));
    });
  });
  describe("context lines", () => {
    it("-A", async () => {
      agree(await compare("-A", "1", "HIT", "{root}/ctx.txt"));
    });
    it("-B", async () => {
      agree(await compare("-B", "1", "HIT", "{root}/ctx.txt"));
    });
    it("-C with line numbers", async () => {
      agree(await compare("-n", "-C", "1", "HIT", "{root}/ctx.txt"));
    });
    it("adjacent matches inside one window stay match lines", async () => {
      const parity = await compare("-n", "-C", "1", "HIT", "{root}/adj.txt");
      agree(parity);
      expect(parity.ours.stdout).toContain("3:HIT");
    });
  });
  describe("awkward files", () => {
    it("reports a binary file on stdout, where grep uses stderr", async () => {
      const parity = await compare("NEEDLE", "{root}/bin.dat");
      agree(parity);
      expect(parity.ours.stdout).toContain("binary file matches");
      expect(parity.ours.stderr).toBe("");
    });
    it("names the binary file when more than one is searched", async () => {
      agree(await compare("NEEDLE", "{root}/a.ts", "{root}/bin.dat"));
    });
    it.each([
      ["-n", "ZQBOM", "{root}/bom.txt"],
      ["-c", "^ZQBOM", "{root}/bom.txt"],
      ["-o", "^.", "{root}/bom.txt"],
      ["-l", "^ZQBOM", "{root}"],
      ["-l", "-F", "\uFEFFZQBOM", "{root}"],
    ])("drops a leading UTF-8 BOM, where grep keeps it: %j", async (...argv) => {
      agree(await compare(...argv));
    });
  });
  describe("failures", () => {
    it("no match exits 1", async () => {
      const parity = await compare("-l", "ABSENT", "{root}");
      agree(parity);
      expect(parity.ours.exitCode).toBe(1);
    });
    it("a missing path fails the run even when another path matched", async () => {
      agree(await compare("NEEDLE", "{root}/missing.ts", "{root}/a.ts"));
    });
  });
  describe("only the matching part", () => {
    it("-o prints each match on its own line", async () => {
      agree(await compare("-o", "HIT", "{root}/adj.txt"));
      agree(await compare("-on", "NEEDLE", "{root}/sub/c.ts"));
      agree(await compare("-o", "NEEDLE", "{root}/sub"));
    });
    it("-o keeps context lines, where grep drops them", async () => {
      agree(await compare("-o", "-C1", "HIT", "{root}/ctx.txt"));
    });
    it("-o with -v prints the selected lines, where grep prints nothing", async () => {
      agree(await compare("-ov", "HIT", "{root}/ctx.txt"));
    });
  });
  describe("quiet", () => {
    it("-q prints nothing and follows the match", async () => {
      const parity = await compare("-q", "NEEDLE", "{root}/a.ts");
      agree(parity);
      expect(parity.ours.stdout).toBe("");
      agree(await compare("--quiet", "ABSENT", "{root}/a.ts"));
    });
    it("-q exits 0 on a match despite a missing path", async () => {
      agree(await compare("-q", "NEEDLE", "{root}/missing.ts", "{root}/a.ts"));
    });
  });
});

function on(parity: ParityFixture | null): ParityFixture {
  if (parity === null) throw new Error("no fixture");
  return parity;
}

describe.skipIf(!REAL_RG)("rg reads hexadecimal escapes as ripgrep does", () => {
  it.each([
    "\\x{61}bc",
    "\\x{FEFF}abc",
    "\\x61bc",
    "\\u{61}bc",
    "\\u0061bc",
    "\\U{61}bc",
    "\\U00000061bc",
    "\\x{0000000000061}bc",
    "\\x{61}{1}bc",
    "\\x{2e}bc",
    "\\\\x{61}bc",
    "[\\x{61}]bc",
    "[\\x{61}-\\x{63}]bc",
    "[^\\x{61}]bc",
    "[\\U{61}\\u{78}]bc",
    "\\x{1F600}bc",
    "\\U0001F600bc",
    "\\u{1F600}+bc",
    "[\\x{1F600}-\\x{1F610}]bc",
    "[\\x{A}x]bc",
    "[^\\x{A}]bc",
    "[\\x{0}\\x{A}]",
    "[\\x{A}-]",
    "[\\x0Ab]bc",
    "[\\x0A0]bc",
    "[\\x00a]bc",
    "[\\u000Ab]bc",
    "[\\U0000000Ab]bc",
    "[\\x0A-\\x0Ab]bc",
    "[]\\x{A}]",
    "[]\\x{61}]bc",
    "[^]\\x{A}]bc",
    "[^]\\x{61}]bc",
    "[]-\\x{61}x]b",
    "[]-\\x{A}]bc",
    "[\\x{0}\\n]",
    "[\\x{0}-\\x{61}]bc",
    "\\x{61}\\-b",
  ])("matches %s", async (pattern) => {
    agree(await on(escapes).compare("rg", "-n", pattern, "{root}/t.txt"));
  });
  it.each([
    "\\x{D800}",
    "\\ud83d\\ude00",
    "\\x{110000}",
    "\\x{}",
    "\\x{zz}",
    "\\x{ 61 }",
    "\\x{61",
    "\\x6",
    "\\u61",
    "\\U0061",
    "\\x{0}",
    "\\x00",
    "\\x{A}",
    "a\\x0A?bc",
    "[\\x{A}]",
    "[\\x{A}-\\x{A}]",
    "[\\x{0}\\x{0}]",
    "[\\x{A}\\x0A]",
    "[\\u000A]",
    "[\\x{A}\\n]",
    "[\\n-\\x{A}]",
  ])("refuses %s", async (pattern) => {
    const parity = await on(escapes).compare("rg", pattern, "{root}/t.txt");
    agree(parity);
    expect(parity.ours.exitCode).toBe(2);
    expect(parity.ours.stderr).not.toBe("");
  });
  it.each([
    ["-S", "\\x{41}bc"],
    ["-S", "\\x{FEFF}abc"],
    ["-S", "\\x{c9}"],
    ["-S", "\\x{e9}"],
    ["-i", "\\x{41}bc"],
    ["-F", "x{61}bc"],
    ["-w", "\\x{61}bc"],
    ["-o", "\\x{1F600}"],
    ["-U", "\\x{A}xbc"],
    ["-U", "\\x{1F600}bc"],
    ["-U", "[\\x{61}\\]]bc"],
    ["-U", "[]\\x{61}\\]]bc"],
    ["-U", "[^\\]\\x{A}]bc"],
    ["-l", "-e", "\\x{1F600}", "-e", "absent"],
  ])("follows %s %s", async (...argv) => {
    agree(await on(escapes).compare("rg", ...argv, "{root}/t.txt"));
  });
  // A known gap: `\-` compiles only without the `u` flag, which has no escape above FFFF.
  it("refuses a set difference rather than reading a range", async () => {
    const { ours } = await on(escapes).compare("rg", "[]--\\x{5E}]b", "{root}/t.txt");
    expect(ours).toMatchObject({ stdout: "", exitCode: 2 });
  });
  it.each([[["\\x{1F600}\\-"]], [["-e", "\\-", "-e", "\\x{1F600}"]]])(
    "refuses what it cannot translate rather than matching nothing: %j",
    async (argv) => {
      const { ours } = await on(escapes).compare("rg", ...argv, "{root}/t.txt");
      expect(ours).toMatchObject({ stdout: "", exitCode: 2 });
      expect(ours.stderr).toContain("above FFFF");
    },
  );
});

describe.skipIf(!REAL_RG)("rg reads a file with a UTF-16 byte order mark", () => {
  const options = [
    ["-n"],
    ["-c"],
    ["-l"],
    ["-q"],
    ["-o"],
    ["-v"],
    ["-i"],
    ["-vc"],
    ["-m1"],
    ["-m1", "-c"],
    ["-m1", "-n", "-A2"],
    ["-n", "-C1"],
    ["-U"],
  ];
  it.each(options.map((argv) => [argv]))("named: %j", async (argv) => {
    for (const name of Object.keys(UTF16)) {
      agree(await on(wide).compare("rg", ...argv, "NEEDLE", `{root}/${name}`));
    }
  });
  // Without context: ripgrep also separates files with `--`, which the walk does not.
  it.each(
    options.filter((argv) => !argv.some((flag) => /^-[AC]/.test(flag))).map((argv) => [argv]),
  )("walked: %j", async (argv) => {
    agree(await on(wide).compare("rg", ...argv, "NEEDLE", "{root}"));
    agree(await on(wide).compare("rg", ...argv, "NEED.E", "{root}"));
  });
  it("does not take the stored bytes for text", async () => {
    // U+6162 U+6364 is stored as the bytes of "badc".
    agree(await on(wide).compare("rg", "-l", "badc", "{root}"));
    agree(await on(wide).compare("rg", "-l", "\u6162", "{root}"));
  });
  it("-U matches across decoded lines", async () => {
    agree(await on(wide).compare("rg", "-U", "one\\nother", "{root}/le.txt"));
  });
  it.each(["-n", "-c", "-l", "-o", "-m1", "-v", "-lv", "-qv", "-cv"])(
    "stops at a NUL among the characters: %s",
    async (flag) => {
      for (const name of Object.keys(NULS)) {
        agree(await on(nuls).compare("rg", flag, "-A1", "NEEDLE", `{root}/${name}`));
        agree(await on(nuls).compare("rg", flag, "NEEDLE", `{root}/${name}`));
      }
      agree(await on(nuls).compare("rg", flag, "NEEDLE", "{root}"));
      agree(await on(nuls).compare("rg", flag, "--no-filename", "NEEDLE", "{root}"));
    },
  );
  it.each([["-U"], ["-U", "-m1"], ["-U", "-c"], ["-U", "-e", "NEEDLE\\n"]])(
    "stops at a NUL in a multiline search: %s %s %s",
    async (...argv) => {
      const pattern = argv.includes("-e") ? [] : ["NEEDLE"];
      for (const path of [...Object.keys(NULS).map((name) => `{root}/${name}`), "{root}"]) {
        agree(await on(nuls).compare("rg", ...argv, ...pattern, path));
      }
    },
  );
});

describe.skipIf(!REAL_RG)("rg -U looks for a NUL in the whole decoded text", () => {
  // ripgrep looks at the first 64 KiB, then only at the lines of each match.
  const long = `NEEDLE\nNEEDLE\n${"zz\n".repeat(40_000)}`;
  const texts = {
    "early.txt": `NEEDLE\n${"zz\n".repeat(5_000)}NEEDLE\n\0\nNEEDLE\n`,
    "edge.txt": `${long.slice(0, 65_535)}\0\n`,
    "past.txt": `${long.slice(0, 65_536)}\0\n`,
    "matched.txt": `${long}NEEDLE\0\nzz\nNEEDLE\n`,
    "line.txt": "NEEDLE\0\n",
    "clean.txt": "NEEDLE\nNEEDLE two\nzz\nx NEEDLE\n",
  };
  const parity = REAL_RG
    ? new ParityFixture(
        Object.fromEntries(Object.entries(texts).map(([name, text]) => [name, utf16(text, "le")])),
      )
    : null;
  afterAll(() => parity?.cleanup());
  it.each([
    ["^NEEDLE"],
    ["NEEDLE$"],
    ["(^|z)NEEDLE"],
    ["NEEDLE\\n"],
    ["NEEDLE[^x]"],
    ["-x", "NEEDLE"],
    ["-w", "NEEDLE"],
    ["\\^NEEDLE|[$]"],
    ["^absent"],
  ])("%s %s", async (...pattern) => {
    for (const flags of [[], ["-n"], ["-l"], ["-q"], ["-c"], ["-m1"], ["-m1", "-c"]]) {
      for (const path of ["{root}", ...Object.keys(texts).map((name) => `{root}/${name}`)]) {
        agree(await on(parity).compare("rg", "-U", ...flags, ...pattern, path));
      }
    }
  });
});

describe.skipIf(!REAL_RG || !REAL_BASH)("rg reports binary data on standard input", () => {
  async function compare(source: string): Promise<void> {
    agreeWithBash(
      await compareWithBash(source, {
        tree: {
          "late.bin": LATE_NUL,
          "later.bin": LATER_NUL,
          "split.bin": SPLIT_NUL,
          "wide.txt": UTF16["le.txt"],
          "nul.txt": NULS["early.txt"],
        },
      }),
    );
  }
  it.each([
    "rg abc",
    "rg -n abc",
    "rg --with-filename abc",
    "rg -c abc",
    "rg -cv abc",
    "rg -l abc",
    "rg -q abc",
    "rg -v abc",
    "rg -o abc",
    "rg -A1 abc",
    "rg -B1 abc",
    "rg absent",
    "rg '^abc$'",
  ])("%s", async (command) => {
    await compare(`printf 'abc\\0\\n' | ${command}`);
    await compare(`printf 'abc\\nq\\0abc\\nabc\\n' | ${command}`);
    await compare(`printf 'zz\\0\\nabc\\n' | ${command}`);
  });
  it.each([
    "printf 'a\\nbc\\0\\n' | rg a",
    "printf '\\xef\\xbb\\xbfa\\nbc\\0\\n' | rg a",
    "rg NEEDLE < late.bin",
    "rg -n -A1 NEEDLE < late.bin",
    "rg -B1 NEEDLE < late.bin",
    "rg -c NEEDLE < late.bin",
    "rg NEEDLE < later.bin",
    "rg -n -C1 NEEDLE < later.bin",
    "rg NEEDLE < split.bin",
    "cat split.bin nofile 2>/dev/null | rg -c NEEDLE",
    "rg -n NEEDLE < wide.txt",
    "rg NEEDLE < nul.txt",
  ])("%s", async (source) => {
    await compare(source);
  });
  it("asks the stage before it for no more than it needs", async () => {
    const shell = on(fixture).shell;
    const direct = await shell.run("cat a.ts missing | grep NEEDLE | head -1");
    const run = await shell.run("cat a.ts missing | rg NEEDLE | head -1");
    expect(run).toEqual(direct);
    expect(run.stderr).toBe("");
  });
});
