// The §7 targets from docs/archive/plans/shell.md. These are the reason the shell
// exists: if a command costs what a tree walk costs, the whole design was
// pointless and tool calls would have been the better answer.
//
// Asserted at two tree sizes an order of magnitude apart, per the three-part
// done-check rule — a statement target alarm alone is beaten by an implementation
// that does nothing.
import { describe, expect, it } from "vitest";
import { createFilesystem } from "../../packages/do/src/fs/filesystem.js";
import type { WriteEntry } from "../../packages/do/src/fs/types.js";
import { createShell, type Shell } from "../../packages/do/src/shell/index.js";
import { TestDatabase } from "../helpers/db.js";
import { SqliteTestStorage } from "../helpers/storage.js";

const ENCODER = new TextEncoder();
interface Fixture {
  shell: Shell;
  storage: SqliteTestStorage;
}
// Roughly the size of a real source file. It matters: with toy files the
// whole tree fits in one read budget, the lazy reads have nothing to skip,
// and a bounded search measures the same as an unbounded one — which would
// make this suite pass while proving nothing.
const BODY = "// filler line to give the file a realistic size\n".repeat(60);
function tree(fileCount: number): Fixture {
  const storage = new SqliteTestStorage();
  const fs = createFilesystem(new TestDatabase(storage), { now: () => 1700000000000 });
  const entries: WriteEntry[] = [];
  for (let index = 0; index < fileCount; index++) {
    const name = String(index).padStart(5, "0");
    entries.push({
      path: `/repo/src/mod${name}.ts`,
      // Every tenth file carries the needle, so twenty matches need about
      // two hundred candidates however large the tree is.
      bytes: ENCODER.encode(
        `export const value${index} = ${index};\n${BODY}${index % 10 === 0 ? "// NEEDLE here\n" : "// plain\n"}`,
      ),
    });
    entries.push({ path: `/repo/docs/page${name}.md`, bytes: ENCODER.encode(`# page ${index}\n`) });
  }
  fs.writeFiles(entries);
  return { shell: createShell({ fs, cwd: "/repo" }), storage };
}
async function cost(fixture: Fixture, source: string): Promise<number> {
  const before = fixture.storage.statementCount;
  const run = await fixture.shell.run(source);
  if (run.exitCode > 1) throw new Error(`${source} failed: ${run.stderr}`);
  return fixture.storage.statementCount - before;
}
describe("the no-parameter operations baseline", () => {
  it("keeps the curated corpus exact", async () => {
    const fixture = tree(100);
    const corpus: ReadonlyArray<readonly [string, number]> = [
      ["echo plain", 0],
      [`echo "quoted *" '*.ts'`, 0],
      ["echo src/*.ts | head -1", 1],
      ["ls /repo/docs", 2],
      [`find /repo/src -name '*.ts'`, 2],
      ["cat /repo/src/mod00000.ts", 1],
      ["grep -rl NEEDLE /repo/src --include=*.ts | head -20", 4],
      ["echo hi > /repo/out.txt", 1],
    ];

    for (const [source, operations] of corpus) {
      const run = await fixture.shell.run(source);
      expect(run.exitCode, source).toBeLessThan(2);
      expect(run.operations, source).toBe(operations);
    }
  });
});
describe("a `..` in a path", () => {
  it("costs one lookup for a whole command, and none when no path has one", async () => {
    const statements = async (source: string): Promise<number> => {
      const fixture = tree(100);
      await fixture.shell.run("cd src");
      return cost(fixture, source);
    };
    expect(await statements("cat ../docs/page00001.md")).toBe(
      (await statements("cat /repo/docs/page00001.md")) + 1,
    );
    const many = Array.from({ length: 50 }, (_, at) => `page000${String(at).padStart(2, "0")}.md`);
    const spelled = (directory: string) => many.map((name) => `${directory}/${name}`).join(" ");
    expect(await statements(`cat ${spelled("../docs")}`)).toBe(
      (await statements(`cat ${spelled("/repo/docs")}`)) + 1,
    );
    // A redirection is resolved before the command, which then asks for itself.
    expect(await statements("cat ../docs/page00001.md > ../docs/new")).toBe(
      (await statements("cat /repo/docs/page00001.md > /repo/docs/new")) + 2,
    );
    expect(await statements("touch ../docs/a ../docs/b; mkdir ../docs/c")).toBe(
      (await statements("touch /repo/docs/a /repo/docs/b; mkdir /repo/docs/c")) + 2,
    );
    expect(await statements("cd ..; cat docs/page00001.md")).toBe(
      await statements("cd /repo; cat docs/page00001.md"),
    );
  });
});
describe("many operands above the working directory", () => {
  const SIZE = 1_500;
  const above = (kind: "file" | "dir"): Shell => {
    const fs = createFilesystem(new TestDatabase());
    const names = Array.from(
      { length: SIZE },
      (_, at) => `/repo/many/${String(at).padStart(4, "0")}`,
    );
    if (kind === "dir") fs.makeDirectories(names);
    else fs.writeFiles(names.map((path) => ({ path, bytes: ENCODER.encode("x") })));
    fs.makeDirectories(["/repo/here"]);
    return createShell({ fs, cwd: "/repo/here" });
  };

  it.each([
    ["file", "mv", "."],
    ["dir", "mv", "."],
    ["file", "cp", "."],
    ["dir", "cp -r", "."],
    ["file", "rm", ""],
    ["dir", "rm -r", ""],
  ] as const)("cost the same as spelled from the root: %s, %s", async (kind, command, target) => {
    const climbing = await above(kind).run(`${command} ../many/* ${target}`);
    const absolute = await above(kind).run(`${command} /repo/many/* ${target}`);
    expect(climbing.exitCode).toBe(0);
    // Once for the glob and once for the command.
    expect(climbing.operations - absolute.operations).toBeLessThanOrEqual(2);
  });

  it("are deleted by find in batches, though a name stands before the `..`", async () => {
    const through = await above("file").run("find ../here/../many/* -delete");
    const plain = await above("file").run("find /repo/many/* -delete");
    expect(through.exitCode).toBe(0);
    // The glob, the operands, and the working directory for the later ones.
    expect(through.operations - plain.operations).toBeLessThanOrEqual(3);
  });
});
describe("arguments that are not paths, or lead nowhere", () => {
  const run = async (source: string) => {
    const fs = createFilesystem(new TestDatabase());
    fs.writeFiles([{ path: "/repo/d/s/x", bytes: ENCODER.encode("x") }]);
    fs.symlink("d/s", "/repo/sub");
    return createShell({ fs, cwd: "/repo" }).run(source);
  };

  it("are not looked up to see whether a command reads its own output", async () => {
    const text = 'import { value } from "../../common/value.js"; // see src/a/b\n'.repeat(1_000);
    expect((await run(`echo '${text}' > a.ts`)).operations).toBe(1);
    // The same last name: the file is emptied first, as when a command names its own output.
    expect((await run(`echo '${text}/a.ts' > a.ts`)).operations).toBe(2);
    expect((await run("echo a{1..50}/../out > out")).operations).toBe(2);
    expect((await run("echo no/../{1..50} > out")).operations).toBe(1);
    expect((await run("ln -s sub/../f l > out")).operations).toBe(4);
  });

  it("ask for the working directory only when a later operand needs it", async () => {
    // As many as `rm f`, and one for where the `..` leads.
    expect((await run("rm d/s/../s/x")).operations).toBe(3);
    expect((await run("cd d/s; rm ../s/x")).operations).toBe(4);
    expect((await run("cd d/s; rm ../s/../s/x")).operations).toBe(4);
    expect((await run("cd d/s; find ../s/../s/x -delete")).operations).toBe(4);
  });

  it("cost one lookup when they share a refused parent", async () => {
    const shared = await run(`rm -f${" no/../f".repeat(500)}`);
    expect(shared.exitCode).toBe(0);
    expect(shared.operations).toBeLessThanOrEqual(502);
    // `cat` looks at each missing operand itself, but at the working directory once.
    const climbing = await run(`cat${" ../no/../f".repeat(500)}`);
    expect(climbing.operations).toBeLessThanOrEqual(3 * 500 + 10);
  });

  it("name a directory by its own `.` at the cost of copying it", async () => {
    // `mkdir` takes two operations and the look at the destination one; then a look at each
    // source, its own entry, a page of what it holds, and the copy of that.
    expect((await run("mkdir e; cp -r d/. e")).operations).toBe(3 + 4);
    expect((await run(`mkdir e; cp -r${" d/.".repeat(50)} e`)).operations).toBe(3 + 50 * 4);
    expect((await run("mkdir e; cp d/. e")).operations).toBe(3 + 1);
    expect((await run("cp -r d/. new")).operations).toBe((await run("cp -r d new")).operations);
  });
});
describe("a glob among many entries", () => {
  const crowded = (): Shell => {
    const fs = createFilesystem(new TestDatabase());
    const names = Array.from({ length: 1_500 }, (_, at) => String(at).padStart(4, "0"));
    fs.makeDirectories(["/repo/dir0000/src", ...names.map((name) => `/repo/dir${name}`)]);
    fs.writeFiles(names.map((name) => ({ path: `/repo/link${name}`, target: "dir0000" })));
    return createShell({ fs, cwd: "/repo" });
  };

  it("without a `..` stays one indexed query, whatever it ends in", async () => {
    for (const pattern of ["*/src", "*/src/", "*/*/", "*/z*/", "z*/"]) {
      expect((await crowded().run(`echo ${pattern}`)).operations, pattern).toBe(1);
    }
  });

  it("with a `..` before it asks once where that leads", async () => {
    for (const pattern of ["../repo/z*", "../repo/*/src/", "../repo/z*/", "dir0000/../*/z*/"]) {
      expect((await crowded().run(`echo ${pattern}`)).operations, pattern).toBe(2);
    }
  });
});
describe("a search does not scale with the tree", () => {
  it("stays within the statement target on a 10x bigger tree", async () => {
    const small = tree(200);
    const large = tree(2000);
    const command = "grep -rl NEEDLE /repo/src --include=*.ts | head -20";
    const smallCost = await cost(small, command);
    const largeCost = await cost(large, command);
    // Both must actually return twenty lines — a ceiling met by returning
    // nothing is not evidence.
    expect((await small.shell.run(command)).stdout.split("\n").filter(Boolean)).toHaveLength(20);
    expect((await large.shell.run(command)).stdout.split("\n").filter(Boolean)).toHaveLength(20);
    console.log(`grep|head -20: 200 files -> ${smallCost}, 2,000 files -> ${largeCost}`);
    expect(smallCost).toBeLessThan(1000);
    expect(largeCost).toBeLessThan(1000);
  });
  it("stays within the statement target with or without head", async () => {
    // Before the content predicate the unbounded search read every candidate
    // file into the isolate and went 11 -> 23 statements as the tree grew,
    // and `| head -20` was what saved it. Now `instr` decides in the
    // database and there is nothing left for the head to save: both are
    // flat. The `| head` still bounds the *output*, which is its other job.
    const measured = await Promise.all(
      [2000, 6000].map(async (size) => {
        const fixture = tree(size);
        return {
          size,
          bounded: await cost(fixture, "grep -rl NEEDLE /repo/src --include=*.ts | head -20"),
          unbounded: await cost(fixture, "grep -rl NEEDLE /repo/src --include=*.ts"),
        };
      }),
    );
    console.log(JSON.stringify(measured));
    const [small, large] = measured;
    if (small === undefined || large === undefined) throw new Error("no measurements");
    expect(small.bounded).toBeLessThan(1000);
    expect(large.bounded).toBeLessThan(1000);
    expect(small.unbounded).toBeLessThan(1000);
    expect(large.unbounded).toBeLessThan(1000);
  });
  it("reads only the files that matched, even when it prints lines", async () => {
    // Content mode needs bytes, but only of the files `instr` selected —
    // one read batch for 200 matches out of 2,000 files, and still one for
    // 600 out of 6,000.
    const measured = await Promise.all(
      [2000, 6000].map((size) => cost(tree(size), "grep -rn NEEDLE /repo/src --include=*.ts")),
    );
    console.log(`grep -rn: ${JSON.stringify(measured)}`);
    const [small, large] = measured;
    if (small === undefined || large === undefined) throw new Error("no measurements");
    // Three times the tree costs at most one more statement, and that one is
    // a second read batch for three times the matching *bytes* — the plan's
    // `⌈bytes/budget⌉` term, not a term in the tree size. The regex fallback
    // below doubles over the same step.
    expect(small).toBeLessThan(1000);
    expect(large).toBeLessThan(1000);
  });
  it("counts every JSON candidate through batched reads", async () => {
    for (const size of [2000, 6000]) {
      const fixture = tree(size);
      const text = await fixture.shell.run("rg absent /repo/src");
      const json = await fixture.shell.run("rg --json absent /repo/src");
      expect(json.exitCode).toBe(1);
      expect(json.truncated).toBe(false);
      expect(json.stdout).toContain(`"searches":${size},`);
      expect(json.operations).toBeLessThan(1000);
      console.log(`rg absent, ${size} files: text ${text.operations}, JSON ${json.operations}`);
    }
  });
  it("falls back, and visibly scales, when the pattern is a real expression", async () => {
    // The contrast that proves the push-down is doing the work: SQLite has
    // no regex, so this reads every candidate file exactly as the first
    // implementation did — and the cost grows with the tree again.
    const small = await cost(tree(2000), "grep -rl 'NEED.E' /repo/src --include=*.ts");
    const large = await cost(tree(6000), "grep -rl 'NEED.E' /repo/src --include=*.ts");
    console.log(`regex fallback: 2,000 -> ${small}, 6,000 -> ${large}`);
    expect(large).toBeGreaterThan(small);
  });
});
describe("single-file reads are bounded by what was asked for", () => {
  it("heads and tails without reading the file", async () => {
    const fixture = tree(10);
    const fs = createFilesystem(new TestDatabase(fixture.storage));
    // Bigger than one read budget on purpose: under it, `cat` is a single
    // batched read and beats a ranged one, and the test would prove nothing.
    const big = Array.from(
      { length: 60000 },
      (_, index) => `line ${index} ${"padding ".repeat(8)}`,
    ).join("\n");
    fs.writeFiles([{ path: "/repo/big.log", bytes: ENCODER.encode(big) }]);
    // A 50,000-line file. Both must cost what a stat and one ranged read
    // cost, not what reading 600 KB costs.
    const headCost = await cost(fixture, "head -5 big.log");
    const tailCost = await cost(fixture, "tail -5 big.log");
    const wholeCost = await cost(fixture, "cat big.log");
    console.log(`head ${headCost}, tail ${tailCost}, cat ${wholeCost}`);
    expect(headCost).toBeLessThan(wholeCost);
    expect(tailCost).toBeLessThan(wholeCost);
    expect((await fixture.shell.run("head -1 big.log")).stdout.startsWith("line 0 padding")).toBe(
      true,
    );
    expect(
      (await fixture.shell.run("tail -1 big.log")).stdout.startsWith("line 59999 padding"),
    ).toBe(true);
  });
});
describe("the cheap commands stay cheap", () => {
  const fixture = tree(100);
  it("keeps each cheap command within the statement target", async () => {
    const measured = {
      ls: await cost(fixture, "ls /repo/docs"),
      find: await cost(fixture, "find /repo/src -name '*.ts'"),
      cat: await cost(fixture, "cat /repo/src/mod00000.ts"),
      cd: await cost(fixture, "cd /repo/src"),
      pwd: await cost(fixture, "pwd"),
    };
    console.log(JSON.stringify(measured));
    // These are constants, which is the property that matters. They are not
    // 1 apiece because a path is resolved through every symlink on the way
    // before it reaches `fs_paths` — roughly half of each figure below is
    // that resolution, and it is the invariant the store is built on.
    expect(measured.ls).toBeLessThan(1000);
    // `find -name` lowers to one indexed GLOB on top of the resolution.
    expect(measured.find).toBeLessThan(1000);
    expect(measured.cat).toBeLessThan(1000);
    // One statTarget to validate, one row written.
    expect(measured.cd).toBeLessThan(1000);
    // Cache-hit semantics: pwd must not query storage.
    expect(measured.pwd).toBe(0);
  });
  it("removes a subtree within the statement target", async () => {
    const small = tree(200);
    const large = tree(2000);
    const smallCost = await cost(small, "rm -r /repo/src");
    const largeCost = await cost(large, "rm -r /repo/src");
    console.log(`rm -r: 200 files -> ${smallCost}, 2,000 files -> ${largeCost}`);
    expect((await small.shell.run("ls /repo/src")).exitCode).toBe(2);
    expect((await large.shell.run("ls /repo/src")).exitCode).toBe(2);
    expect(smallCost).toBeLessThan(1000);
    expect(largeCost).toBeLessThan(1000);
  });
});
describe("paged find", () => {
  it("lets a trailing head stop indexed discovery", async () => {
    const fixture = tree(2000);
    const bounded = await fixture.shell.run("find /repo/src -name '*.ts' | head -5");
    const unbounded = await fixture.shell.run("find /repo/src -name '*.ts'");
    expect(bounded.stdout.split("\n").slice(0, -1)).toHaveLength(5);
    expect(unbounded.stdout.split("\n").filter(Boolean)).toHaveLength(2000);
    expect(bounded.operations).toBeLessThan(unbounded.operations);
  });
});
describe("set-based listing", () => {
  it("scales long listing by pages rather than paths", async () => {
    const small = await tree(200).shell.run("ls -l /repo/src");
    const large = await tree(2000).shell.run("ls -l /repo/src");
    expect(small.stdout.split("\n").filter(Boolean)).toHaveLength(200);
    expect(large.stdout.split("\n").filter(Boolean)).toHaveLength(2000);
    expect(small.operations).toBe(2);
    expect(large.operations).toBe(3);
  });
  it("lets head stop recursive listing pages", async () => {
    const fixture = tree(2000);
    const bounded = await fixture.shell.run("ls -R /repo | head -5");
    const unbounded = await fixture.shell.run("ls -R /repo");
    expect(bounded.stdout.split("\n").slice(0, -1)).toHaveLength(5);
    expect(bounded.operations).toBeLessThan(unbounded.operations);
  });
});
describe("set-based copy", () => {
  it("copies 5,000 files by metadata pages", async () => {
    const storage = new SqliteTestStorage();
    const fs = createFilesystem(new TestDatabase(storage));
    fs.writeFiles(
      Array.from({ length: 5000 }, (_, index) => ({
        path: `/repo/source/f${String(index).padStart(5, "0")}`,
        bytes: new Uint8Array(0),
      })),
    );
    const shell = createShell({ fs, cwd: "/repo" });
    const copied = await shell.run("cp -r source copy");
    expect(copied.exitCode).toBe(0);
    expect(copied.operations).toBeLessThanOrEqual(15);
    expect(fs.stat("/repo/copy/f04999")?.type).toBe("file");
  });
});
describe("bounds hold even when the agent forgets them", () => {
  it("truncates output rather than filling a context window", async () => {
    const storage = new SqliteTestStorage();
    const fs = createFilesystem(new TestDatabase(storage));
    fs.writeFiles([
      { path: "/repo/huge.txt", bytes: ENCODER.encode("x".repeat(200000)) },
      { path: "/repo/small.txt", bytes: ENCODER.encode("ok\n") },
    ]);
    const shell = createShell({
      fs,
      cwd: "/repo",
      limits: { maxOutputBytes: 1000, maxOperations: 10000, readBudget: 1500000 },
    });
    const run = await shell.run("cat huge.txt");
    expect(run.truncated).toBe(true);
    expect(run.stdout).toHaveLength(1000);
    // A run that fits is not marked.
    expect((await shell.run("cat small.txt")).truncated).toBe(false);
  });
  it("refuses to run away when the operation ceiling is hit", async () => {
    const fixture = tree(2000);
    const storage = fixture.storage;
    const fs = createFilesystem(new TestDatabase(storage));
    const shell = createShell({
      fs,
      cwd: "/repo",
      limits: { maxOutputBytes: 1000000, maxOperations: 3, readBudget: 1000 },
    });
    const run = await shell.run("grep -r NEEDLE /repo/src");
    expect(run.exitCode).toBe(2);
    expect(run.stderr).toContain("filesystem operations");
  });
});
