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
      "emoji.txt": "a\n\n\u{1F600} a\u{1F600}b\n",
      "words.txt": `${"abcdefghij".repeat(4)}\n`,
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
    "[[:^ascii:]]",
    "[[:ascii:]]",
    "[a~~b~~c]",
    "(?x)[ ^a ]",
    "(?x)[ ] a ]",
    "(?x)[A- ]b]",
    "(?x)[a- ]",
    "(?x)[a - c]",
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
    "a**b",
    "a?+b",
    "a+*b",
    "a{1,2}{2}b",
    "(?U)a*+b",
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

  it.each(["(", "a)", "[a", "(?=a)", "(a)\\1", "\\q", "*a", "a{2,1}", "[z-a]", "a{99999999999}"])(
    "refuses %s",
    async (pattern) => {
      const parity = await compare(pattern, "{root}/t.txt");
      agree(parity);
      expect(parity.ours.exitCode).toBe(2);
      expect(parity.ours.stderr).not.toBe("");
    },
  );

  it("refuses a chain of `~~` it would have to write out in full", async () => {
    const { ours } = await compare(`[${"a~~".repeat(40)}b]`, "{root}/t.txt");
    expect(ours).toMatchObject({ stdout: "", exitCode: 2 });
  });

  it("does not hang on stacked repetitions", async () => {
    agree(await compare("\\p{L}(?:\\p{L}**0\\d)*[^\\p{L}\\s\\d]!", "{root}/words.txt"));
  });

  it.each(["(", "["])("refuses %s nested too deep, as ripgrep does", async (open) => {
    const close = open === "(" ? ")" : "]";
    for (const depth of [100, 249, 250, 3_000]) {
      agree(await compare(`${open.repeat(depth)}a${close.repeat(depth)}`, "{root}/t.txt"));
    }
  });

  it.each([
    ["-U", "-n", "^$"],
    ["-U", "-c", "^\\s*$"],
  ])("%j finds nothing inside a character: %j %j", async (...flags) => {
    agree(await compare(...flags, "{root}/emoji.txt"));
  });

  it("refuses a newline in a fixed string", async () => {
    agree(await compare("-F", "abc\nABC", "{root}/t.txt"));
  });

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

describe.skipIf(!REAL_RG)("rg meets a NUL where ripgrep's reads end", () => {
  const MARK = [0xef, 0xbb, 0xbf];
  /**
   * `hit`, then a NUL at the offset, behind a byte order mark or not. The lines are short:
   * a long one makes ripgrep read larger pieces of the files after it.
   */
  function file(nul: number, mark: readonly number[]): Uint8Array {
    const bytes = new TextEncoder().encode("x\n".repeat(nul / 2 + 1_000));
    bytes.set([...mark, ...new TextEncoder().encode("hit\n")]);
    bytes.set([10, 0, 10], nul - 1);
    bytes.set(new TextEncoder().encode("\nhit\n"), nul + 1_000);
    return bytes;
  }
  const names = [65_535, 65_536, 65_538, 65_539, 65_540, 80_000].flatMap((nul) => [
    { name: `plain-${nul}`, bytes: file(nul, []) },
    { name: `marked-${nul}`, bytes: file(nul, MARK) },
  ]);
  const files = REAL_RG
    ? new ParityFixture(Object.fromEntries(names.map(({ name, bytes }) => [name, bytes])))
    : null;
  afterAll(() => files?.cleanup());

  it.each([[[]], [["-l"]], [["-c"]], [["-n", "-A1"]]])("in a walked file: %j", async (flags) => {
    if (files === null) throw new Error("no fixture");
    agree(await files.compare("rg", ...flags, "hit", "{root}"));
  });
});
