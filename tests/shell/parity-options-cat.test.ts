// `cat`'s display options against uutils cat through Bash: numbering,
// squeezing, visible ends, tabs and control bytes, and clap's diagnostics.
// `--help` and `--version` describe the host binary and are refused locally.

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
  "f.txt": "a\tb\n\n\n\nc\x01d\x7f\xc3\xa9\r\n\nlast",
  "g.txt": "one\n\n\ntwo\n",
  "crlf.txt": "x\r\ny\rz\r",
  "blank.txt": "\n\n\n",
  "high.bin": new Uint8Array([0x80, 0x89, 0x8a, 0x9b, 0xa0, 0xff, 0x0a, 0x00, 0x1f, 0x0a]),
  "dir/inner.txt": "inner\n",
};

describe("the cat options parity suite has something to compare against", () => {
  it("found GNU bash", () => {
    expect(REAL_BASH).toBe(true);
  });
});

describe.skipIf(!REAL_BASH)("cat options match uutils cat", () => {
  async function compare(source: string): Promise<void> {
    agreeWithBash(await compareWithBash(source, { tree: TREE }));
  }

  it.each([
    "cat -n f.txt",
    "cat -b f.txt",
    "cat -s f.txt",
    "cat -E f.txt",
    "cat -T f.txt",
    "cat -v f.txt",
    "cat -A f.txt",
    "cat -e f.txt",
    "cat -t f.txt",
    "cat -u f.txt",
    "cat -nb f.txt",
    "cat -bn f.txt",
    "cat -sn f.txt",
    "cat -sb f.txt",
    "cat -nE f.txt",
    "cat -sA g.txt",
    "cat -nsET f.txt",
    "cat -n -s g.txt",
    "cat -E crlf.txt",
    "cat -A crlf.txt",
    "cat -T crlf.txt",
    "cat -v high.bin",
    "cat -T high.bin",
    "cat -A high.bin",
    "cat -s blank.txt",
    "cat -sn blank.txt",
    "cat -b blank.txt",
    "cat -nE blank.txt",
  ])("renders one file: %j", async (source) => {
    await compare(source);
  });

  it.each([
    "cat --number f.txt",
    "cat --number-nonblank g.txt",
    "cat --squeeze-blank g.txt",
    "cat --show-ends g.txt",
    "cat --show-tabs f.txt",
    "cat --show-nonprinting f.txt",
    "cat --show-all f.txt",
    "cat --num f.txt",
    "cat --squeeze g.txt",
    "cat --show-t f.txt",
  ])("accepts the long spelling: %j", async (source) => {
    await compare(source);
  });

  it.each([
    "cat -n f.txt g.txt",
    "cat -s g.txt blank.txt g.txt",
    "cat -b g.txt f.txt",
    "cat -n crlf.txt g.txt",
    "printf 'p\\n\\nq\\n' | cat -n",
    "printf 'p\\n\\nq\\n' | cat -n -",
    "printf 'p\\n' | cat -n g.txt - g.txt",
    "printf 'p\\n' | cat - g.txt",
    "printf 'p\\n' | cat - -",
    "printf 'p\\n' | cat -",
    "cat -- g.txt",
    "cat -n -- g.txt",
    "cat -A -n f.txt | head -3",
  ])("renders across inputs: %j", async (source) => {
    await compare(source);
  });

  it.each([
    "cat -x f.txt",
    "cat -nx f.txt",
    "cat -xn f.txt",
    "cat --foo f.txt",
    "cat --show f.txt",
    "cat --numbr f.txt",
    "cat --x f.txt",
    "cat --number=3 f.txt",
    "cat --number-nonblank=x f.txt",
    "cat -n=3 f.txt",
    "cat -5 f.txt",
  ])("refuses with clap's diagnostic: %j", async (source) => {
    await compare(source);
  });

  it.each([
    "cat -n missing.txt",
    "cat -n g.txt missing.txt g.txt",
    "cat missing.txt",
    "cat g.txt missing.txt",
    "cat -- -n",
    "cat -n dir",
    "cat dir",
    "cat dir g.txt",
  ])("reports unreadable operands: %j", async (source) => {
    await compare(source);
  });
});

describe.skipIf(!REAL_BASH)("cat exits with the number of failed inputs", () => {
  it.each([
    "cat dir missing.txt; echo $?",
    "cat -n dir missing.txt g.txt gone.txt; echo $?",
    "cat missing.txt missing.txt missing.txt; echo $?",
    "cat g.txt missing.txt | cat - dir gone.txt; echo $?",
    "cat g.txt g.txt dir g.txt missing.txt >> g.txt; echo $?; cat g.txt",
    "cat - g.txt missing.txt < g.txt >> g.txt; echo $?; cat g.txt",
    "cat --foo missing.txt dir; echo $?",
  ])("%j", async (source) => {
    agreeWithBash(await compareWithBash(source, { tree: TREE }));
  });

  it.each([255, 256, 257])("keeps one byte of %i failures", async (count) => {
    const operands = Array.from({ length: count }, (_, index) => `m${index}`).join(" ");
    for (const flags of ["", "-n "]) {
      agreeWithBash(await compareWithBash(`cat ${flags}${operands}; echo $?`, { tree: TREE }));
    }
  });
});

describe.skipIf(!REAL_BASH)("cat reads several names of one file", () => {
  it.each([
    "cat f.txt hf",
    "cat hf f.txt h2",
    "cat g.txt hf f.txt crlf.txt h2 g.txt",
    "cat ./f.txt hf f.txt",
    "cat *",
    "cat e e2; echo $?",
    "cat e hf e2 f.txt",
    "cat big big2 g.txt | wc -c",
    "cat big big2 f.txt big hf | md5sum",
    "cat hf f.txt missing.txt h2; echo $?",
    "ls *f* | xargs cat",
  ])("%j", async (source) => {
    const names = "ln f.txt hf; ln f.txt h2; : > e; ln e e2";
    const big = source.includes("big") ? "; seq 1 200000 > big; ln big big2" : "";
    agreeWithBash(await compareWithBash(`${names}${big}; ${source}`, { tree: TREE }));
  });
});

describe.skipIf(!REAL_BASH)("cat recognises its output through a link", () => {
  it.each([
    "ln -s g.txt link; cat g.txt >> link; echo $?; cat g.txt",
    "ln -s g.txt link; cat link >> g.txt; echo $?; cat g.txt",
    "ln -s g.txt link; cat link >> link; echo $?; cat g.txt",
    "ln -s g.txt a; ln -s a b; cat -n b crlf.txt a >> g.txt; echo $?; cat g.txt",
    "ln g.txt hard; cat hard >> g.txt; echo $?; cat g.txt",
    "ln -s g.txt lg; ln g.txt hg; cat lg hg >> g.txt; echo $?; cat g.txt",
    "ln g.txt hg; ln g.txt hg2; cat f.txt hg hg2 >> g.txt; echo $?; cat g.txt",
    "ln f.txt hf; ln -s g.txt lg; cat f.txt hf lg >> g.txt; echo $?; cat g.txt",
    "ln f.txt hf; cat f.txt crlf.txt hf f.txt missing.txt hf >> g.txt; echo $?; cat g.txt",
    "ln -s dir d; cat d/inner.txt >> dir/inner.txt; echo $?; cat dir/inner.txt",
    "ln -s g.txt link; env cat link >> g.txt; echo $?; cat g.txt",
    "ln -s g.txt link; cat link > other; echo $?; cat other",
    "ln -s g.txt link; cat link >> other; echo $?; cat other",
    ": > e; ln -s e link; cat link >> e; echo $?; cat e",
    ": > e; ln -s e link; cat g.txt link >> e; echo $?; cat e",
    ": > e; cat g.txt e >> e; echo $?; cat e",
    ": > e; cat e g.txt >> e; echo $?; cat e",
    "printf '\\r' > cr; : > e; cat -E cr e >> e; echo $?; cat e",
    "printf '\\r' > cr; : > e; cat -E cr g.txt e >> e; echo $?; cat e",
    "ln -s new link; cat g.txt link >> new; echo $?; cat new",
    "ln -s new link; cat g.txt new >> link; echo $?; cat new",
    "printf 'one\\n\\n\\ntwo\\n' > twin; cat twin >> g.txt; echo $?; cat g.txt",
    "ln -s g.txt link; cat crlf.txt link f.txt link >> g.txt; echo $?; cat g.txt",
    "printf '%2000001s' x > big; ln -s big link; cat g.txt link g.txt >> big; echo $?; wc -c < big",
    "printf '%2000001s' x > big; ln -s g.txt link; cat big crlf.txt link f.txt >> g.txt; echo $?; wc -c < g.txt",
    "printf '%2000001s' x > big; ln -s big link; cat big crlf.txt link f.txt >> other; echo $?; wc -c < other",
    "ln -s nowhere link; cat link g.txt >> other; echo $?; cat other",
    "printf '%2000001s' x > big; ln -s big link; cat big >> link; echo $?; wc -c < big",
    "printf '%2000001s' x > big; ln -s big link; cat link >> big; echo $?; wc -c < big",
  ])("%j", async (source) => {
    agreeWithBash(await compareWithBash(source, { tree: TREE }));
  });
});

describe.skipIf(!REAL_BASH)("cat loses no operand around a file read by itself", () => {
  const big = "printf '%2000001s' x > big";
  it.each([
    "cat big /dev/null",
    "cat /dev/null big",
    "cat /dev/null big /dev/null",
    "cat g.txt big /dev/null f.txt",
    "cat g.txt big f.txt /dev/null",
    "cat g.txt big g.txt",
    "cat g.txt big f.txt big g.txt",
    "cat big g.txt /dev/null big g.txt",
    "cat g.txt big missing.txt /dev/null dir f.txt",
    "cat /dev/null /dev/null",
  ])("%s", async (command) => {
    for (const redirection of ["> new", ">> new", ">> crlf.txt"]) {
      const target = redirection.replace(/^>+ /, "");
      const source = `${big}; ${command} ${redirection}; echo $?; wc -c < ${target}; head -c 40 ${target}; tail -c 40 ${target}`;
      const parity = await compareWithBash(source, { tree: TREE });
      agreeWithBash(parity);
      expect(new TextDecoder().decode(parity.ours.stderr)).toBe(
        new TextDecoder().decode(parity.bash.stderr),
      );
    }
  });
});

describe("cat's same-file check costs a stat of the output for each batched read", () => {
  // Without the check each source here opens its output, reads, and writes once. An
  // operand is asked for its inode only when it has the output's size. One more operation
  // finds the working directory.
  it.each([
    ["cat a b > out", 4],
    ["printf x | cat >> out", 3],
    ["cat a >> new", 5],
    ["cat a >> out", 5],
    ["cat a b >> out", 5],
    ["cat a >> twin", 6],
  ])("%s: %i operations", async (source, operations) => {
    const fs = createFilesystem(new TestDatabase());
    const bytes = new TextEncoder().encode("x\n");
    fs.writeFiles([
      ...["a", "b", "twin"].map((name) => ({ path: `/repo/${name}`, bytes })),
      { path: "/repo/out", bytes: new TextEncoder().encode("longer\n") },
    ]);
    const run = await createShell({ fs, cwd: "/repo" }).run(source);
    expect(run).toMatchObject({ exitCode: 0, operations });
  });

  it("appends thousands of files within the operation limit", async () => {
    const fs = createFilesystem(new TestDatabase());
    const files = Array.from({ length: 9_000 }, (_, index) => ({
      path: `/repo/many/${index}`,
      bytes: new TextEncoder().encode("x\n"),
    }));
    fs.writeFiles([...files, { path: "/repo/out", bytes: new TextEncoder().encode("longer\n") }]);
    const run = await createShell({ fs, cwd: "/repo" }).run("cat many/* >> out");
    expect(run).toMatchObject({ stderr: "", exitCode: 0 });
    expect(run.operations).toBeLessThan(50);
    expect(fs.stat("/repo/out")?.size).toBe(7 + 9_000 * 2);
  });

  it("finds the output among many operands without looking them all up each time", async () => {
    const fs = createFilesystem(new TestDatabase());
    const files = Array.from({ length: 3_000 }, (_, index) => ({
      path: `/repo/many/${index}`,
      bytes: new TextEncoder().encode("x\n"),
    }));
    // `big` fills a batch by itself, so the output has grown when the next one is read.
    fs.writeFiles([...files, { path: "/repo/big", bytes: new Uint8Array(2_000_000) }]);
    const shell = createShell({ fs, cwd: "/repo" });
    const run = await shell.run(
      "printf 'longer\\n' > out; ln -s out l; cat big many/* l big >> out",
    );
    expect(run).toMatchObject({ stderr: "cat: l: input file is output file\n", exitCode: 1 });
    expect(run.operations).toBeLessThan(100);
    expect(fs.stat("/repo/out")?.size).toBe(7 + 4_000_000 + 3_000 * 2);
  });

  it("names each operand of one path as it was typed", async () => {
    const fs = createFilesystem(new TestDatabase());
    fs.writeFiles([{ path: "/repo/g", bytes: new Uint8Array([10]) }]);
    const run = await createShell({ fs, cwd: "/repo" }).run("ln -s g lg; cat ./lg lg >> g");
    expect(run.stderr).toBe(
      "cat: ./lg: input file is output file\ncat: lg: input file is output file\n",
    );
  });

  it("writes the operands before one that cannot be looked up", async () => {
    const fs = createFilesystem(new TestDatabase());
    fs.writeFiles(
      ["f", "o"].map((name) => ({ path: `/repo/${name}`, bytes: new Uint8Array([10]) })),
    );
    const shell = createShell({ fs, cwd: "/repo" });
    expect((await shell.run("ln -s loop loop; cat f loop o >> o")).exitCode).toBe(1);
    expect(fs.stat("/repo/o")?.size).toBe(2);
  });
});

describe("cat refuses what describes the host binary", () => {
  it.each(["cat --help", "cat -h", "cat --version", "cat -V"])("%s", async (source) => {
    const fs = createFilesystem(new TestDatabase());
    fs.writeFiles([{ path: "/repo", mode: 0o755 }]);
    const shell = createShell({ fs, cwd: "/repo" });
    const run = await shell.exec(source);
    expect(run.exitCode).toBe(2);
    expect(run.stdout).toEqual(new Uint8Array());
    expect(new TextDecoder().decode(run.stderr)).toMatch(
      /^cat: --(help|version) is not supported\n$/,
    );
  });
});

describe("cat display state crosses read chunks", () => {
  it.each([
    "cat -A f.txt g.txt crlf.txt",
    "cat -ns g.txt blank.txt",
    "cat -E crlf.txt",
    "cat -vb high.bin",
  ])("renders %s the same with a 3-byte read budget", async (source) => {
    const run = async (readBudget: number): Promise<Uint8Array> => {
      const fs = createFilesystem(new TestDatabase());
      fs.writeFiles([
        { path: "/repo", mode: 0o755 },
        ...Object.entries(TREE).map(([relative, content]) => ({
          path: `/repo/${relative}`,
          bytes: typeof content === "string" ? new TextEncoder().encode(content) : content,
        })),
      ]);
      const limits = { maxOutputBytes: 1_000_000, maxOperations: 10_000, readBudget };
      const shell = createShell({ fs, cwd: "/repo", limits });
      const result = await shell.exec(source);
      expect(result.exitCode).toBe(0);
      return result.stdout;
    };
    expect(await run(3)).toEqual(await run(1_500_000));
  });
});
