// Bash parity covers admitted printf forms. Unsupported forms are pinned locally.

import { beforeEach, describe, expect, it } from "vitest";

import { createFilesystem } from "../../packages/do/src/fs/filesystem.js";
import { createShell, type Shell } from "../../packages/do/src/shell/index.js";
import { TestDatabase } from "../helpers/db.js";
import {
  agreeWithBash,
  agreeWithBashInvalidPrintfFormat,
  compareWithBash,
  REAL_BASH,
} from "../helpers/shell-parity.js";

describe.skipIf(!REAL_BASH)("printf matches Bash", () => {
  async function compare(source: string): Promise<void> {
    agreeWithBash(await compareWithBash(source));
  }

  it("formats strings, literal percent signs, and signed decimals", async () => {
    await compare(String.raw`printf '[%s] %% %d %d %d\n' hello 0 +12 -3`);
  });

  it("recycles the format while operands remain", async () => {
    await compare(String.raw`printf '%s\n' alpha beta gamma`);
  });

  it("uses empty strings and zero for missing operands", async () => {
    await compare(String.raw`printf '<%s><%s><%d><%d>\n' one 2`);
  });

  it("writes the admitted escapes as exact bytes, including NUL", async () => {
    const parity = await compareWithBash(String.raw`printf 'A\0B\nC\tD\rE\\F'`);
    agreeWithBash(parity);
    expect(parity.ours.stdout).toEqual(new Uint8Array([65, 0, 66, 10, 67, 9, 68, 13, 69, 92, 70]));
  });

  it("matches Bash output and status for an invalid conversion", async () => {
    agreeWithBashInvalidPrintfFormat(await compareWithBash("printf 'before:%s:%Z:after' value"));
  });

  it.each([
    "printf '%5s|%-5s|%.2s|%5.2s|' ab ab abc abcdef",
    "printf '%05d|%-05d|%3d|%.3d|%+d|% d|' 42 42 5 7 5 5",
    "printf '%*d|%-*d|%.*f|' 5 1 -4 2 2 3.14159",
    "printf '%x %X %o %u %#x %#o|' 255 255 8 7 255 8",
    "printf '%x %u %o|' -1 -1 -1",
    "printf '%f %e %g %G|' 1.5 1.5 0.0001 1e-10",
    "printf '%.0f %.0f %.0f %10.3e %#.3g|' 0.5 1.5 2.5 12345.678 1",
    "printf '%f|' inf 1e3 0x1p3 .5",
    "printf '%c%c|%5c|%c|' ab x ''",
    "printf '%ld %hd %lld %zd' 1 2 3 4",
    `printf '%d|%i|%d|%d' 0x1f 010 "'A" ' 12'`,
    String.raw`printf -- '%s\n' x`,
  ])("formats widths, precisions, and conversions: %j", async (source) => {
    await compare(source);
  });

  it.each([
    String.raw`printf '%b|' 'a\tb' 'x\0101y' 'x\18y' 'a\qb' 'a\'`,
    String.raw`printf '%-4b|%4b|%.2b|' 'a\tb' x 'abc\n'`,
    String.raw`printf '%b|' 'a\cb' x`,
    String.raw`printf '\0101|\18|\x41\x4142|a\qb|a\cb|\e[1m'`,
  ])("expands escapes in the format and in %%b: %j", async (source) => {
    await compare(source);
  });

  it.each([
    "printf '%d|' 12abc",
    "printf '%d|' 0x",
    "printf '%d|' 08",
    "printf '%f|' 1.5x",
    "printf '%s %d %s|' a b c",
    "printf '%d|' 99999999999999999999",
    "printf 'x%'",
    "printf '%5%'",
  ])("prints the value and status Bash does for a bad operand: %j", async (source) => {
    const parity = await compareWithBash(source);
    expect(parity.ours.stdout).toEqual(parity.bash.stdout);
    expect(parity.ours.exitCode).toBe(parity.bash.exitCode);
  });
});

describe("printf intentional local refusals", () => {
  let shell: Shell;

  beforeEach(() => {
    const fs = createFilesystem(new TestDatabase());
    fs.mkdir("/repo");
    shell = createShell({ fs, cwd: "/repo" });
  });

  it.each([
    ["%q", "printf '%q' value", "%q is not supported"],
    ["%a", "printf '%a' 1", "%a is not supported"],
    ["%(...)T", "printf '%(%F)T' -1", "%(...)T is not supported"],
    ["\\u", String.raw`printf '\u00e9'`, "escape \\u is not supported"],
    ["-v", "printf -v x '%s' value", "-v is not supported"],
  ])("refuses %s", async (_name, source, diagnostic) => {
    const run = await shell.exec(source);
    expect(run.stdout).toEqual(new Uint8Array());
    expect(new TextDecoder().decode(run.stderr)).toBe(`printf: ${diagnostic}\n`);
    expect(run.exitCode).toBe(2);
  });

  it("refuses a field wider than the retained budget instead of truncating it", async () => {
    const run = await shell.exec("printf '%999999999s' x");
    expect(run.stdout).toEqual(new Uint8Array());
    expect(run.exitCode).not.toBe(0);
  });

  it("remains bounded by the shell stdout sink", async () => {
    const fs = createFilesystem(new TestDatabase());
    fs.mkdir("/repo");
    const bounded = createShell({
      fs,
      cwd: "/repo",
      limits: { maxOutputBytes: 4, maxOperations: 10, readBudget: 100 },
    });
    const run = await bounded.exec("printf '%s' abcdef");
    expect(run.stdout).toEqual(new TextEncoder().encode("abcd"));
    expect(run.truncated).toBe(true);
    expect(run.operations).toBe(0);
  });
});
