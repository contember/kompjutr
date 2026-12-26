// Rust's regular expressions, as ripgrep reads them and JavaScript does not.
// The danger is a pattern that compiles and silently matches something else.
import { afterAll, describe, expect, it } from "vitest";
import { agree, ParityFixture, REAL_RG } from "../helpers/parity.js";

const LATE = `needle\n${"x\n".repeat(40_000)}\0\nneedle\n`;
const fixture = REAL_RG
  ? new ParityFixture({
      "t.txt":
        "abc\nABC\nxabc\n]\n[x]\na]\n12\nab12\n\u00e9t\u00e9 foo\nfoo\u00e9\nfoo bar\na-b\na&&b\n" +
        "a.b\na b\n{y}\n\u0391\u0392\u03b3\n",
      "late.txt": LATE,
      "one.txt": "zero\nneedle\ntwo\n",
      "sub/two.txt": "needle\ntwo\n",
    })
  : null;
afterAll(() => fixture?.cleanup());

describe.skipIf(!REAL_RG)("rg reads a pattern as ripgrep does", () => {
  async function compare(...argv: string[]) {
    if (fixture === null) throw new Error("no fixture");
    return fixture.compare("rg", ...argv);
  }

  it.each([
    "[]a]",
    "[^]a]",
    "[a[0-9]]",
    "[[:alpha:][0-9]]b",
    "[[:^digit:]]",
    "^[[:^digit:]]+$",
    "[a-c&&[b-z]]",
    "[a-c--b]",
    "[a-c~~b-d]",
    "[&]",
    "\\Aabc",
    "abc\\z",
    "(?i)abc",
    "a(?i)b(?-i)c",
    "(?i:A)bc",
    "(?x) a b c",
    "(?P<n>a)bc",
    "(?<n>a)bc",
    "\\p{Lu}",
    "\\p{Greek}",
    "\\PL",
    "\\w+",
    "\\bfoo\\b",
    "\\<foo\\>",
    "\\d{2,}",
    "a\\-b",
    "a++b",
  ])("%s", async (pattern) => {
    agree(await compare("-n", pattern, "{root}/t.txt"));
    agree(await compare("-c", pattern, "{root}/t.txt"));
  });

  it.each([
    ["-e", "zzz", "-e", "a\\-b"],
    ["-S", "\\Sbc"],
    ["-S", "\\p{L}bc"],
    ["-S", "aBc"],
    ["-S", "\\x41bc"],
    ["-w", "foo"],
    ["-w", "-i", "ABC"],
    ["-lw", "t"],
    ["-lx", "bc"],
    ["-F", "a.b"],
    ["-F", "-w", "foo"],
  ])("%j %j %j %j", async (...argv) => {
    agree(await compare(...argv, "{root}/t.txt"));
  });

  it.each(["(", "a)", "[a", "(?=a)", "(a)\\1", "\\q", "*a", "a{2,1}", "[z-a]"])(
    "refuses %s",
    async (pattern) => {
      const parity = await compare(pattern, "{root}/t.txt");
      agree(parity);
      expect(parity.ours.exitCode).toBe(2);
      expect(parity.ours.stderr).not.toBe("");
    },
  );

  it("separates the context of one file from that of the next", async () => {
    agree(await compare("-C1", "needle", "{root}/one.txt", "{root}/sub/two.txt"));
    agree(await compare("-A1", "two", "{root}/one.txt", "{root}/sub"));
  });

  it.each([[[]], [["-n"]], [["-l"]], [["-c"]], [["-q"]]])(
    "a walked file with a NUL past its first 64 KiB: %j",
    async (flags) => {
      agree(await compare(...flags, "needle", "{root}"));
    },
  );
});
