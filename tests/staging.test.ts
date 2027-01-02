import { linkSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SqlDatabase } from "../packages/do/src/db/db.js";
import type { ScanEntry } from "../packages/do/src/fs/types.js";
import { utf8, utf8Decoder } from "../packages/git/src/common/bytes.js";
import { GitError, PathspecNotFoundError } from "../packages/git/src/common/errors.js";
import { hashObject } from "../packages/git/src/common/objects.js";
import { comparePaths } from "../packages/git/src/common/streams.js";
import { createSqliteSparseCapability } from "../packages/git/src/do-fs/index.js";
import { IGNORE_LIMITS } from "../packages/git/src/ignore/index.js";
import { checkoutTree } from "../packages/git/src/ops/checkout/checkout.js";
import type { GitContext } from "../packages/git/src/ops/core/context.js";
import { checkout } from "../packages/git/src/ops/refs/refs.js";
import type { Repository } from "../packages/git/src/ops/repository/repository.js";
import { add, lsFiles, reset, rm } from "../packages/git/src/ops/staging/staging.js";
import type { IndexStore } from "../packages/git/src/store/index.js";
import { GitFixture } from "./helpers/git.js";
import { importFixture } from "./helpers/import.js";
import { makeRepo, type TestRepository, writeWorkFile } from "./helpers/workspace.js";
import { CountingWorktree } from "./helpers/worktree.js";

/**
 * The oracle throughout is `git ls-files -s`, which prints
 * `<mode> <oid> <stage>\t<path>` with the mode as six octal digits. Our
 * index stores the mode as a number, so render it the same way: `0o100644`
 * back to base 8 is already "100644", and the pad only guards a hypothetical
 * short mode.
 */
function indexLines(repo: Repository): string[] {
  return repo.checkout
    .indexEntries()
    .map(
      (entry) =>
        `${entry.mode.toString(8).padStart(6, "0")} ${entry.oid} ${entry.stage}\t${entry.path}`,
    );
}

function gitIndexLines(fixture: GitFixture): string[] {
  const output = fixture.git("ls-files", "-s");
  return output === "" ? [] : output.split("\n");
}

const fixtures: GitFixture[] = [];

function newFixture(): GitFixture {
  const fixture = new GitFixture().init();
  fixtures.push(fixture);
  return fixture;
}

afterEach(() => {
  while (fixtures.length > 0) fixtures.pop()?.dispose();
});

class RecordingIndexAncestorDatabase implements SqlDatabase {
  constructor(
    private readonly delegate: SqlDatabase,
    private readonly queries: string[],
  ) {}

  run(query: string, ...bindings: unknown[]): void {
    this.delegate.run(query, ...bindings);
  }

  all<Row extends object>(query: string, ...bindings: unknown[]): Row[] {
    return this.delegate.all<Row>(query, ...bindings);
  }

  one<Row extends object>(query: string, ...bindings: unknown[]): Row | undefined {
    return this.delegate.one<Row>(query, ...bindings);
  }

  scalar<T>(query: string, ...bindings: unknown[]): T | undefined {
    return this.delegate.scalar<T>(query, ...bindings);
  }

  iterate(query: string, ...bindings: unknown[]): Iterable<Record<string, unknown>> {
    this.queries.push(query);
    return this.delegate.iterate(query, ...bindings);
  }

  transactionSync<T>(closure: () => T): T {
    return this.delegate.transactionSync(closure);
  }
}

/** A workspace whose objects, refs, working tree and index match a fixture's HEAD. */
async function clonedFrom(fixture: GitFixture): Promise<TestRepository> {
  const workspace = makeRepo("/");
  await importFixture(fixture, workspace.repo.checkout);
  checkoutTree(workspace.repo, workspace.worktree, workspace.repo.headTree());
  // The fixture clock is frozen, so a later same-size edit would land on the
  // checkout's own mtime and read as clean — git's racily-clean window.
  workspace.tick(1000);
  return workspace;
}

function writeBoth(
  workspace: TestRepository,
  fixture: GitFixture,
  path: string,
  content: string,
): void {
  writeWorkFile(workspace, `/${path}`, content);
  fixture.write(path, content);
}

function removeBoth(workspace: TestRepository, fixture: GitFixture, path: string): void {
  workspace.worktree.unlink(`/${path}`);
  fixture.remove(path);
}

function nativeAddContext(
  workspace: TestRepository,
  statementCounts?: number[],
  rowCounts?: number[],
  ancestorStatementCounts?: number[],
  ancestorRowCounts?: number[],
  ancestorQueries?: string[],
): Pick<GitContext, "selectedPaths" | "sparseWorkspace"> {
  const source = createSqliteSparseCapability(workspace.database.db).selected;
  const ancestorDatabase =
    ancestorQueries === undefined
      ? workspace.database.db
      : new RecordingIndexAncestorDatabase(workspace.database.db, ancestorQueries);
  const sparseWorkspace = createSqliteSparseCapability(ancestorDatabase).workspace;
  const indexAncestorFacts = sparseWorkspace.indexAncestorFacts;
  if (indexAncestorFacts === undefined) throw new Error("native ancestor source is unavailable");
  return {
    sparseWorkspace: {
      ...sparseWorkspace,
      indexAncestorFacts(request) {
        const before = workspace.storage.statementCount;
        const rowsBefore = workspace.storage.rowCount;
        const result = indexAncestorFacts(request);
        ancestorStatementCounts?.push(workspace.storage.statementCount - before);
        ancestorRowCounts?.push(workspace.storage.rowCount - rowsBefore);
        return result;
      },
    },
    selectedPaths: {
      select(request) {
        const before = workspace.storage.statementCount;
        const rowsBefore = workspace.storage.rowCount;
        const result = source.select(request);
        statementCounts?.push(workspace.storage.statementCount - before);
        rowCounts?.push(workspace.storage.rowCount - rowsBefore);
        return result;
      },
    },
  };
}

describe("add", () => {
  it("stages mixed exact, overlapping directory, conflict, and non-BMP paths like git", () => {
    const fixture = newFixture();
    fixture.git("config", "core.quotePath", "false");
    const workspace = makeRepo("/");
    const astral = "\u{10000}.txt";
    const bmp = "\ue000.txt";
    const files: ReadonlyArray<readonly [string, string]> = [
      ["exact.txt", "exact\n"],
      ["dir/a.txt", "a\n"],
      ["dir/nested/b.txt", "b\n"],
      [astral, "astral\n"],
      [bmp, "bmp\n"],
      ["conflict.txt", "resolved\n"],
      ["unrelated.txt", "unrelated\n"],
    ];
    for (const [path, content] of files) {
      writeBoth(workspace, fixture, path, content);
    }
    const conflictRows: string[] = [];
    for (const stage of [1, 2, 3]) {
      const content = `stage ${stage}\n`;
      const oid = hashObject("blob", utf8.encode(content));
      workspace.repo.checkout.indexPut({
        path: "conflict.txt",
        stage,
        mode: 0o100644,
        oid,
        size: null,
        mtime: null,
        ino: null,
      });
      expect(fixture.gitInput(content, "hash-object", "-w", "--stdin")).toBe(oid);
      conflictRows.push(`100644 ${oid} ${stage}\tconflict.txt`);
    }
    fixture.gitInput(`${conflictRows.join("\n")}\n`, "update-index", "--index-info");
    const specs = [bmp, "dir/nested", "exact.txt", "dir", astral, "conflict.txt"];
    const sourceStatements: number[] = [];

    add(
      workspace.repo,
      workspace.worktree,
      { paths: specs },
      nativeAddContext(workspace, sourceStatements),
    );
    fixture.git("add", "--", ...specs);

    // The third lookup asks for a `.git` above the named paths.
    expect(sourceStatements).toEqual([4, 4, 4]);
    expect(indexLines(workspace.repo)).toEqual(gitIndexLines(fixture));
    expect(lsFiles(workspace.repo)).not.toContain("unrelated.txt");
  });

  it("stages both file-directory replacement directions like git", async () => {
    const fixture = newFixture();
    fixture.write("to-dir", "old file\n");
    fixture.write("to-file/old.txt", "old child\n");
    fixture.commit("base");
    const workspace = await clonedFrom(fixture);

    workspace.worktree.unlink("/to-dir");
    fixture.remove("to-dir");
    writeBoth(workspace, fixture, "to-dir/new.txt", "new child\n");
    workspace.worktree.removeFiles(["/to-file"], { recursive: true, force: true });
    fixture.remove("to-file");
    writeBoth(workspace, fixture, "to-file", "new file\n");
    const sourceStatements: number[] = [];

    add(
      workspace.repo,
      workspace.worktree,
      { paths: ["to-file", "to-dir"] },
      nativeAddContext(workspace, sourceStatements),
    );
    fixture.git("add", "--", "to-file", "to-dir");

    expect(sourceStatements).toEqual([4, 4]);
    expect(indexLines(workspace.repo)).toEqual(gitIndexLines(fixture));
  });

  it("removes an indexed descendant when an exact worktree path is a file", () => {
    const workspace = makeRepo("/");
    const oldOid = workspace.repo.store.write("blob", utf8.encode("old\n"));
    workspace.repo.checkout.indexReplace([
      {
        path: "a",
        stage: 0,
        mode: 0o100644,
        oid: oldOid,
        size: null,
        mtime: null,
        ino: null,
      },
      {
        path: "a/b",
        stage: 0,
        mode: 0o100644,
        oid: oldOid,
        size: null,
        mtime: null,
        ino: null,
      },
    ]);
    writeWorkFile(workspace, "/a", "resolved\n");
    const sourceStatements: number[] = [];

    add(
      workspace.repo,
      workspace.worktree,
      { paths: ["a"] },
      nativeAddContext(workspace, sourceStatements),
    );

    expect(sourceStatements).toEqual([4, 4]);
    expect(workspace.repo.checkout.indexEntries()).toEqual([
      expect.objectContaining({
        path: "a",
        stage: 0,
        mode: 0o100644,
        oid: hashObject("blob", utf8.encode("resolved\n")),
      }),
    ]);
  });

  it("keeps native ignored and unmatched semantics without publishing partial index changes", () => {
    const fixture = newFixture();
    const workspace = makeRepo("/");
    writeBoth(workspace, fixture, ".gitignore", "*.log\n");
    writeBoth(workspace, fixture, "ignored.log", "ignored\n");
    writeBoth(workspace, fixture, "kept.txt", "kept\n");
    const context = nativeAddContext(workspace);

    add(workspace.repo, workspace.worktree, { paths: [".gitignore"] }, context);
    fixture.git("add", ".gitignore");
    add(workspace.repo, workspace.worktree, { paths: ["ignored.log"] }, context);
    expect(indexLines(workspace.repo)).toEqual(gitIndexLines(fixture));

    expect(() =>
      add(workspace.repo, workspace.worktree, { paths: ["kept.txt", "missing.txt"] }, context),
    ).toThrow(PathspecNotFoundError);
    expect(lsFiles(workspace.repo)).toEqual([".gitignore"]);

    add(workspace.repo, workspace.worktree, { paths: ["ignored.log"], force: true }, context);
    fixture.git("add", "-f", "ignored.log");
    expect(indexLines(workspace.repo)).toEqual(gitIndexLines(fixture));
  });

  it("refuses a pathspec beyond a symlink once the selected source falls back", () => {
    const workspace = makeRepo("/");
    workspace.repo.checkout.indexPut({
      path: "link/child.txt",
      stage: 0,
      mode: 0o100644,
      oid: workspace.repo.store.write("blob", utf8.encode("old\n")),
      size: null,
      mtime: null,
      ino: null,
    });
    writeWorkFile(workspace, "/target/child.txt", "new\n");
    workspace.worktree.symlink("target", "/link");
    writeWorkFile(workspace, "/other.txt", "other\n");
    const before = workspace.repo.checkout.indexEntries();
    const sourceStatements: number[] = [];

    expect(() =>
      add(
        workspace.repo,
        workspace.worktree,
        { paths: ["other.txt", "link/child.txt"] },
        nativeAddContext(workspace, sourceStatements),
      ),
    ).toThrowError(
      expect.objectContaining({
        code: "EPATHSPEC",
        message: "pathspec 'link/child.txt' is beyond a symbolic link",
      }),
    );

    expect(sourceStatements).toEqual([3]);
    expect(workspace.repo.checkout.indexEntries()).toEqual(before);
  });

  it("falls back before mutation when exact classification exceeds source capacity", () => {
    const fixture = newFixture();
    const workspace = makeRepo("/");
    writeBoth(workspace, fixture, "a.txt", "a\n");
    writeBoth(workspace, fixture, "b.txt", "b\n");
    const selectedPaths = createSqliteSparseCapability(workspace.database.db).selected;
    const sparseWorkspace = createSqliteSparseCapability(workspace.database.db).workspace;

    add(
      workspace.repo,
      workspace.worktree,
      { paths: ["a.txt"] },
      {
        selectedPaths,
        sparseWorkspace: {
          ...sparseWorkspace,
          indexAncestorFacts() {
            throw new GitError("E2BIG", "injected selected ancestor capacity");
          },
        },
      },
    );
    fixture.git("add", "a.txt");

    expect(indexLines(workspace.repo)).toEqual(gitIndexLines(fixture));
    expect(lsFiles(workspace.repo)).toEqual(["a.txt"]);
  });

  it("falls back for selected-path capacity and unavailable results", () => {
    for (const mode of ["capacity", "unavailable"]) {
      const workspace = makeRepo("/");
      writeWorkFile(workspace, "/a.txt", `${mode}\n`);

      add(
        workspace.repo,
        workspace.worktree,
        { paths: ["a.txt"] },
        {
          selectedPaths: {
            select() {
              if (mode === "capacity") throw new GitError("E2BIG", "injected source capacity");
              return { available: false };
            },
          },
        },
      );

      expect(workspace.repo.checkout.indexGet("a.txt")?.oid, mode).toBe(
        hashObject("blob", utf8.encode(`${mode}\n`)),
      );
    }
  });

  it("stages a single new file the way git does", () => {
    const fixture = newFixture();
    const workspace = makeRepo("/");
    writeBoth(workspace, fixture, "a.txt", "a\n");
    writeBoth(workspace, fixture, "b.txt", "b\n");

    add(workspace.repo, workspace.worktree, { paths: ["a.txt"] });
    fixture.git("add", "a.txt");

    expect(indexLines(workspace.repo)).toEqual(gitIndexLines(fixture));
    expect(lsFiles(workspace.repo)).toEqual(["a.txt"]);
  });

  it("stages two hard links to one file the way git does", () => {
    const fixture = newFixture();
    const workspace = makeRepo("/");
    writeBoth(workspace, fixture, "a.txt", "linked\n");
    workspace.worktree.link("/a.txt", "/b.txt");
    linkSync(join(fixture.dir, "a.txt"), join(fixture.dir, "b.txt"));

    add(workspace.repo, workspace.worktree, { paths: ["a.txt", "b.txt"] });
    fixture.git("add", "--", "a.txt", "b.txt");

    expect(indexLines(workspace.repo)).toEqual(gitIndexLines(fixture));
  });

  it("stages a directory pathspec the way git does", () => {
    const fixture = newFixture();
    const workspace = makeRepo("/");
    writeBoth(workspace, fixture, "src/a.ts", "export const a = 1;\n");
    writeBoth(workspace, fixture, "src/nested/b.ts", "export const b = 2;\n");
    writeBoth(workspace, fixture, "top.txt", "top\n");

    add(workspace.repo, workspace.worktree, { paths: ["src"] });
    fixture.git("add", "src");

    expect(indexLines(workspace.repo)).toEqual(gitIndexLines(fixture));
    expect(lsFiles(workspace.repo)).toEqual(["src/a.ts", "src/nested/b.ts"]);
  });

  it("stages default glob pathspecs including nested paths, and refuses an unmatched glob", () => {
    const fixture = newFixture();
    const workspace = makeRepo("/");
    writeBoth(workspace, fixture, "src/a.ts", "a\n");
    writeBoth(workspace, fixture, "src/nested/b.ts", "b\n");
    writeBoth(workspace, fixture, "src/c.txt", "c\n");

    add(workspace.repo, workspace.worktree, { paths: ["src/*.ts"] });
    fixture.git("add", "src/*.ts");
    expect(indexLines(workspace.repo)).toEqual(gitIndexLines(fixture));
    expect(() => add(workspace.repo, workspace.worktree, { paths: ["src/*.rs"] })).toThrowError(
      expect.objectContaining({ code: "EPATHSPEC" }),
    );
    expect(indexLines(workspace.repo)).toEqual(gitIndexLines(fixture));
  });

  it("rejects excessive wildcard structure before changing the index", () => {
    const workspace = makeRepo("/");
    writeWorkFile(workspace, "/file.ts", "contents\n");
    expect(() =>
      add(workspace.repo, workspace.worktree, { paths: ["*".repeat(4_097)] }),
    ).toThrowError(expect.objectContaining({ code: "E2BIG" }));
    expect(lsFiles(workspace.repo)).toEqual([]);
  });

  it("does not count glob matches inside excluded nested roots", () => {
    const workspace = makeRepo("/");
    writeWorkFile(workspace, "/nested/hidden.ts", "nested\n");
    expect(() =>
      add(workspace.repo, workspace.worktree, {
        paths: ["nested/*.ts"],
        excludeRoots: ["/nested"],
      }),
    ).toThrowError(expect.objectContaining({ code: "EPATHSPEC" }));
    expect(lsFiles(workspace.repo)).toEqual([]);
  });

  it("does not load ignore rules when updating tracked paths", () => {
    const workspace = makeRepo("/");
    writeWorkFile(workspace, "/tracked.txt", "one\n");
    add(workspace.repo, workspace.worktree, { paths: ["tracked.txt"], force: true });
    writeWorkFile(workspace, "/.gitignore", "#".repeat(IGNORE_LIMITS.fileBytes + 1));
    writeWorkFile(workspace, "/tracked.txt", "two\n");

    add(workspace.repo, workspace.worktree, { paths: ["tracked.txt"] });

    expect(workspace.repo.checkout.indexGet("tracked.txt")?.oid).toBe(
      hashObject("blob", utf8.encode("two\n")),
    );
    writeWorkFile(workspace, "/new.txt", "new\n");
    expect(() => add(workspace.repo, workspace.worktree, { paths: ["new.txt"] })).toThrow(
      /fileBytes/,
    );
  });

  it("stages new, modified and deleted tracked files with all", async () => {
    const fixture = newFixture();
    fixture.write("keep.txt", "keep\n");
    fixture.write("mod.txt", "one\n");
    fixture.write("gone.txt", "gone\n");
    fixture.commit("first");
    const workspace = await clonedFrom(fixture);

    writeBoth(workspace, fixture, "mod.txt", "two\n");
    writeBoth(workspace, fixture, "sub/new.txt", "new\n");
    removeBoth(workspace, fixture, "gone.txt");

    add(workspace.repo, workspace.worktree, { paths: [], all: true });
    fixture.git("add", "-A");

    expect(indexLines(workspace.repo)).toEqual(gitIndexLines(fixture));
    expect(lsFiles(workspace.repo)).toEqual(["keep.txt", "mod.txt", "sub/new.txt"]);
  });

  it("stages an executable file as 100755", () => {
    const fixture = newFixture();
    const workspace = makeRepo("/");
    workspace.worktree.writeFile("/run.sh", new TextEncoder().encode("#!/bin/sh\necho hi\n"), {
      mode: 0o755,
    });
    fixture.writeExecutable("run.sh", "#!/bin/sh\necho hi\n");

    add(workspace.repo, workspace.worktree, { paths: ["run.sh"] });
    fixture.git("add", "run.sh");

    expect(indexLines(workspace.repo)).toEqual(gitIndexLines(fixture));
    expect(indexLines(workspace.repo)[0]).toMatch(/^100755 /);
  });

  it("stages a symlink as 120000", () => {
    const fixture = newFixture();
    const workspace = makeRepo("/");
    writeBoth(workspace, fixture, "target.txt", "t\n");
    workspace.worktree.symlink("target.txt", "/link");
    fixture.symlink("target.txt", "link");

    add(workspace.repo, workspace.worktree, { paths: ["."] });
    fixture.git("add", ".");

    expect(indexLines(workspace.repo)).toEqual(gitIndexLines(fixture));
    expect(indexLines(workspace.repo).some((line) => line.startsWith("120000 "))).toBe(true);
  });

  it("leaves untracked files alone when trackedOnly is set", async () => {
    const fixture = newFixture();
    fixture.write("tracked.txt", "one\n");
    fixture.commit("first");
    const workspace = await clonedFrom(fixture);

    writeBoth(workspace, fixture, "tracked.txt", "two\n");
    writeBoth(workspace, fixture, "untracked.txt", "new\n");

    add(workspace.repo, workspace.worktree, { paths: [], all: true, trackedOnly: true });
    fixture.git("add", "-u");

    expect(indexLines(workspace.repo)).toEqual(gitIndexLines(fixture));
    expect(lsFiles(workspace.repo)).toEqual(["tracked.txt"]);
  });

  it("skips an ignored path unless force is set", () => {
    const fixture = newFixture();
    const workspace = makeRepo("/");
    writeBoth(workspace, fixture, ".gitignore", "*.log\n");
    writeBoth(workspace, fixture, "x.log", "noisy\n");

    add(workspace.repo, workspace.worktree, { paths: [".gitignore"] });
    fixture.git("add", ".gitignore");

    add(workspace.repo, workspace.worktree, { paths: ["x.log"] });
    expect(lsFiles(workspace.repo)).toEqual([".gitignore"]);

    add(workspace.repo, workspace.worktree, { paths: ["x.log"], force: true });
    fixture.git("add", "-f", "x.log");
    expect(indexLines(workspace.repo)).toEqual(gitIndexLines(fixture));
  });

  it("stages what is tracked in an ignored directory and nothing else there", () => {
    const fixture = newFixture();
    const workspace = makeRepo("/");
    for (const path of ["out/deep/kept.txt", "out/gone.txt", "out/other/x.txt", "src/a.txt"]) {
      writeBoth(workspace, fixture, path, "one\n");
    }
    add(workspace.repo, workspace.worktree, { paths: ["out/deep", "out/gone.txt"] });
    fixture.git("add", "out/deep", "out/gone.txt");
    writeBoth(workspace, fixture, ".gitignore", "out/\nbuild\n!build/keep.txt\n");
    writeBoth(workspace, fixture, "build/keep.txt", "no\n");
    writeBoth(workspace, fixture, "out/deep/kept.txt", "two\n");
    workspace.worktree.unlink("/out/gone.txt");
    fixture.remove("out/gone.txt");

    // Nested roots take the full scan, as a scratch index does.
    add(workspace.repo, workspace.worktree, { paths: [], all: true, excludeRoots: ["/none"] });
    fixture.git("add", "-A");
    expect(indexLines(workspace.repo)).toEqual(gitIndexLines(fixture));
  });

  it("does not count the files of an ignored directory against the scan limit", () => {
    const workspace = makeRepo("/");
    writeWorkFile(workspace, "/.gitignore", "node_modules\n");
    writeWorkFile(workspace, "/a.txt", "a\n");
    const bytes = utf8.encode("x");
    workspace.worktree.writeFiles(
      Array.from({ length: 50_001 }, (_, index) => ({ path: `/node_modules/${index}`, bytes })),
    );
    const options = { excludeRoots: ["/none"] };
    // A walk in path order meets this one only after the ignored directory.
    writeWorkFile(workspace, "/src/z.ts", "z\n");
    add(workspace.repo, workspace.worktree, { ...options, paths: ["*.ts"] });
    expect(lsFiles(workspace.repo)).toEqual(["src/z.ts"]);
    expect(() =>
      add(workspace.repo, workspace.worktree, { ...options, paths: ["node_modules/*"] }),
    ).toThrow(expect.objectContaining({ code: "EPATHSPEC" }));
    add(workspace.repo, workspace.worktree, { ...options, paths: [], all: true });
    const update = { ...options, paths: [], all: true, trackedOnly: true, force: true };
    add(workspace.repo, workspace.worktree, update);
    expect(lsFiles(workspace.repo)).toEqual([".gitignore", "a.txt", "src/z.ts"]);
    expect(() =>
      add(workspace.repo, workspace.worktree, { ...options, paths: [], all: true, force: true }),
    ).toThrow(expect.objectContaining({ code: "E2BIG" }));
  });

  it("stages tracked paths without reading ignore rules it does not need", () => {
    const workspace = makeRepo("/");
    writeWorkFile(workspace, "/d/a.txt", "a\n");
    const options = { excludeRoots: ["/none"] };
    add(workspace.repo, workspace.worktree, { ...options, paths: [], all: true });
    const rules = Array.from({ length: 9000 }, (_, index) => `x${index}`).join("\n");
    writeWorkFile(workspace, "/.gitignore", rules);
    writeWorkFile(workspace, "/new/b.bin", "b\n");
    const update = { ...options, paths: [], all: true, trackedOnly: true };
    for (const change of [
      update,
      { ...update, force: true },
      { ...options, paths: ["d"] },
      { ...options, paths: ["*.txt"] },
    ]) {
      const before = indexLines(workspace.repo);
      writeWorkFile(workspace, "/d/a.txt", `${before.join()}\n`);
      add(workspace.repo, workspace.worktree, change);
      expect(indexLines(workspace.repo)).not.toEqual(before);
      expect(lsFiles(workspace.repo)).toEqual(["d/a.txt"]);
    }
  });

  it.each(["checkout", "scratch"])(
    "finds tracked directories past the bounded set by a range seek: %s index",
    (kind) => {
      const workspace = makeRepo("/");
      const { repo, worktree } = workspace;
      // "-", "." and "!" sort before "/", "0" right after it.
      const kept = ["a!/x", "a-b/x", "a.b/x", "a/b/c", "a0/x"];
      for (const path of kept) writeWorkFile(workspace, `/${path}`, "new\n");
      writeWorkFile(workspace, "/a/b0/x", "untracked\n");
      writeWorkFile(workspace, "/aa/x", "untracked\n");
      writeWorkFile(workspace, "/.gitignore", "a*/\n");
      const oid = repo.store.write("blob", utf8.encode("old\n"));
      const gone = Array.from({ length: 50_001 }, (_, index) => `gone/${index}/x`);
      const entries = [...kept, ...gone].sort(comparePaths).map((path) => ({
        ...{ path, stage: 0, mode: 0o100644, oid },
        ...{ size: null, mtime: null, ino: null },
      }));
      const db = repo.store.db;
      const iterate = db.iterate.bind(db);
      let seek: { query: string; bindings: Parameters<typeof db.iterate>[1][] } | undefined;
      db.iterate = (query, ...bindings) => {
        if (query.includes("entry.path < ?")) seek = { query, bindings };
        return iterate(query, ...bindings);
      };
      const stage = (index: IndexStore): string[] => {
        index.indexReplace(entries);
        add(repo, worktree, { paths: [], all: true, excludeRoots: ["/none"] }, undefined, index);
        return [...index.indexScan()].flatMap((entry) => (entry.oid === oid ? [] : [entry.path]));
      };
      const staged =
        kind === "checkout" ? stage(repo.checkout) : repo.store.withScratchIndex("probe", stage);
      expect(staged).toEqual([".gitignore", ...kept]);
      if (seek === undefined) throw new Error("the index was not asked for a directory");
      const plan = db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${seek.query}`, ...seek.bindings);
      expect(plan.map((row) => row.detail).join()).toContain("(path,stage)>(?,?) AND path<?");
    },
  );

  it.each([
    ["a directory becomes a file", ["a/b/x", "a/c"], "a", ["?", "a", "a*", ""]],
    ["a file becomes a directory", ["a"], "a/b/c", ["a/b", "a/b/c", "a/*", "*c", "a", ""]],
  ])("replaces what a tree cannot hold beside a new path: %s", (_name, tracked, next, specs) => {
    for (const kind of ["checkout", "scratch"]) {
      for (const spec of specs) {
        const fixture = newFixture();
        const workspace = makeRepo("/");
        const { repo, worktree, context } = workspace;
        for (const path of [...tracked, "a!", "a-b", "a0", "z"]) {
          writeBoth(workspace, fixture, path, "old\n");
        }
        add(repo, worktree, { paths: [], all: true });
        fixture.git("add", "-A");
        worktree.rm("/a", { recursive: true });
        rmSync(join(fixture.dir, "a"), { recursive: true });
        writeBoth(workspace, fixture, next, "new\n");
        fixture.git("add", "--", spec === "" ? "." : spec);
        const expected = gitIndexLines(fixture);
        if (kind === "checkout") {
          add(repo, worktree, { paths: [spec === "" ? "." : spec] }, context);
          expect(indexLines(repo), spec).toEqual(expected);
          continue;
        }
        const paths = repo.store.withScratchIndex("probe", (scratch) => {
          scratch.indexReplace(repo.checkout.indexScan());
          add(repo, worktree, { paths: [spec === "" ? "." : spec] }, undefined, scratch);
          return [...scratch.indexScan()].map((entry) => entry.path);
        });
        expect(paths, spec).toEqual(expected.map((line) => line.split("\t")[1]));
      }
    }
  });

  it.each([
    ["a", ["a/b", "a/c"], "?"],
    ["a/b", ["a"], "*b"],
  ])(
    "resets %s over a staged entry that a tree cannot hold beside it",
    async (head, staged, glob) => {
      const fixture = newFixture();
      fixture.write(head, "head\n");
      fixture.commit("head");
      const workspace = makeRepo("/");
      await importFixture(fixture, workspace.repo.checkout);
      const { repo, worktree, context } = workspace;
      fixture.git("rm", "-rq", "--cached", ".");
      rmSync(join(fixture.dir, "a"), { recursive: true });
      for (const path of staged) writeBoth(workspace, fixture, path, "new\n");
      add(repo, worktree, { paths: [], all: true });
      fixture.git("add", "-A");
      reset(context, repo, worktree, { paths: [glob] });
      fixture.git("reset", "-q", "--", glob);
      expect(indexLines(repo)).toEqual(gitIndexLines(fixture));
    },
  );

  it.each([
    ["a", "a/b"],
    ["a/b", "a"],
  ])("checks out %s over a staged %s", async (head, staged) => {
    const fixture = newFixture();
    fixture.write(head, "head\n");
    fixture.write("a-b", "head\n");
    fixture.commit("head");
    const workspace = makeRepo("/");
    await importFixture(fixture, workspace.repo.checkout);
    const { repo, worktree, context } = workspace;
    rmSync(join(fixture.dir, "a"), { recursive: true });
    writeBoth(workspace, fixture, "a-b", "head\n");
    writeBoth(workspace, fixture, staged, "new\n");
    add(repo, worktree, { paths: [], all: true });
    fixture.git("add", "-A");
    checkout(context, repo, worktree, { ref: "HEAD", paths: [head] });
    fixture.git("checkout", "HEAD", "--", head);
    expect(indexLines(repo)).toEqual(gitIndexLines(fixture));
  });

  it("resets an unmerged path to its one entry of HEAD", async () => {
    const fixture = newFixture();
    fixture.write("a", "head\n");
    fixture.commit("head");
    const workspace = makeRepo("/");
    await importFixture(fixture, workspace.repo.checkout);
    const { repo, worktree, context } = workspace;
    const oid = repo.store.write("blob", utf8.encode("side\n"));
    repo.checkout.indexReplace(
      [1, 2, 3].map((stage) => ({
        ...{ path: "a", stage, mode: 0o100644, oid },
        ...{ size: null, mtime: null, ino: null },
      })),
    );
    reset(context, repo, worktree, { paths: ["a"] });
    expect(indexLines(repo)).toEqual(gitIndexLines(fixture));
  });

  it("keeps the unmerged stages of a file whose path gets a directory", () => {
    const fixture = newFixture();
    const workspace = makeRepo("/");
    const oid = workspace.repo.store.write("blob", utf8.encode("side\n"));
    fixture.write("side", "side\n");
    fixture.git("hash-object", "-w", "side");
    fixture.remove("side");
    const stages = [1, 2].map((stage) => `100644 ${oid} ${stage}\ta`);
    fixture.gitInput(`${stages.join("\n")}\n`, "update-index", "--index-info");
    workspace.repo.checkout.indexReplace(
      [1, 2].map((stage) => ({
        ...{ path: "a", stage, mode: 0o100644, oid },
        ...{ size: null, mtime: null, ino: null },
      })),
    );
    writeBoth(workspace, fixture, "a/b", "new\n");
    add(workspace.repo, workspace.worktree, { paths: ["a/b"] }, workspace.context);
    fixture.git("add", "a/b");
    expect(indexLines(workspace.repo)).toEqual(gitIndexLines(fixture));
  });

  it("reports a pathspec that matches nothing", () => {
    const workspace = makeRepo("/");
    writeWorkFile(workspace, "/a.txt", "a\n");

    expect(() => add(workspace.repo, workspace.worktree, { paths: ["nosuch.txt"] })).toThrow(
      PathspecNotFoundError,
    );
    expect(() => add(workspace.repo, workspace.worktree, { paths: ["a.txt", "nope/"] })).toThrow(
      /pathspec 'nope' did not match any files/,
    );
    expect(lsFiles(workspace.repo)).toEqual([]);
  });

  it("does nothing when the pathspec list is empty", () => {
    const workspace = makeRepo("/");
    writeWorkFile(workspace, "/a.txt", "a\n");
    add(workspace.repo, workspace.worktree, { paths: [] });
    expect(lsFiles(workspace.repo)).toEqual([]);
  });

  it("replaces conflict-only stages for present and deleted paths", () => {
    const workspace = makeRepo("/");
    writeWorkFile(workspace, "/present.txt", "resolved\n");
    for (const path of ["present.txt", "deleted.txt"]) {
      for (const stage of [1, 2, 3]) {
        workspace.repo.checkout.indexPut({
          path,
          stage,
          mode: 0o100644,
          oid: String(stage).repeat(40),
          size: null,
          mtime: null,
          ino: null,
        });
      }
    }

    add(workspace.repo, workspace.worktree, { paths: [], all: true });

    expect(workspace.repo.checkout.indexEntries()).toEqual([
      expect.objectContaining({
        path: "present.txt",
        stage: 0,
        oid: hashObject("blob", utf8.encode("resolved\n")),
      }),
    ]);
  });

  it("keeps the first durable index page when the second read window fails", () => {
    class SecondWindowFailureWorktree extends CountingWorktree {
      calls = 0;

      override readFiles(paths: readonly string[], options?: { budget?: number }) {
        this.calls++;
        if (this.calls === 2) throw new GitError("E2BIG", "injected second-window read failure");
        return super.readFiles(paths, options);
      }
    }

    const workspace = makeRepo("/");
    const bytes = utf8.encode("x\n");
    workspace.worktree.writeFiles(
      Array.from({ length: 1_001 }, (_, index) => ({
        path: `/f${index.toString().padStart(4, "0")}.txt`,
        bytes,
      })),
    );
    const worktree = new SecondWindowFailureWorktree(workspace.worktree);
    const beforeObjects = workspace.repo.store.objectCount();

    expect(() => add(workspace.repo, worktree, { paths: [], all: true, force: true })).toThrow(
      expect.objectContaining({ code: "E2BIG" }),
    );

    expect(worktree.calls).toBe(2);
    expect(
      workspace.repo.checkout.indexEntries().map((entry) => ({
        path: entry.path,
        oid: entry.oid,
      })),
    ).toEqual(
      Array.from({ length: 512 }, (_, index) => ({
        path: `f${index.toString().padStart(4, "0")}.txt`,
        oid: hashObject("blob", bytes),
      })),
    );
    expect(workspace.repo.store.objectCount()).toBe(beforeObjects + 1);
  });

  it("does not charge an AddIndexPath alias as a second retained path", () => {
    const workspace = makeRepo("/");
    const oid = workspace.repo.store.write("blob", utf8.encode("indexed\n"));
    const suffix = "x".repeat(8_000);
    const paths = Array.from(
      { length: 700 },
      (_, index) => `${index.toString().padStart(3, "0")}-${suffix}`,
    );
    for (const path of paths) {
      workspace.repo.checkout.indexPut({
        path,
        stage: 0,
        mode: 0o100644,
        oid,
        size: null,
        mtime: null,
        ino: null,
      });
    }
    const beforeObjects = workspace.repo.store.objectCount();

    expect(() => add(workspace.repo, workspace.worktree, { paths: [], all: true })).not.toThrow();

    expect(workspace.repo.checkout.indexEntries()).toEqual([]);
    expect(workspace.repo.store.objectCount()).toBe(beforeObjects);
    for (const path of paths) expect(workspace.worktree.stat(`/${path}`)).toBeNull();
  });
});

describe("rm", () => {
  it("removes nested paths matched by a default glob without requiring recursive", async () => {
    const fixture = newFixture();
    fixture.write("src/a.ts", "a\n");
    fixture.write("src/nested/b.ts", "b\n");
    fixture.write("src/c.txt", "c\n");
    fixture.commit("base");
    const workspace = await clonedFrom(fixture);

    rm(workspace.repo, workspace.worktree, { paths: ["src/*.ts"] });
    fixture.git("rm", "-q", "src/*.ts");

    expect(indexLines(workspace.repo)).toEqual(gitIndexLines(fixture));
    expect(workspace.worktree.stat("/src/a.ts")).toBeNull();
    expect(workspace.worktree.stat("/src/nested/b.ts")).toBeNull();
    expect(workspace.worktree.stat("/src/c.txt")).not.toBeNull();
    expect(() => rm(workspace.repo, workspace.worktree, { paths: ["src/*.rs"] })).toThrowError(
      expect.objectContaining({ code: "EPATHSPEC" }),
    );
    expect(indexLines(workspace.repo)).toEqual(gitIndexLines(fixture));
  });
  it("removes a clean tracked path from the index and working tree", async () => {
    const fixture = newFixture();
    fixture.write("a.txt", "a\n");
    fixture.write("b.txt", "b\n");
    fixture.commit("base");
    const workspace = await clonedFrom(fixture);

    rm(workspace.repo, workspace.worktree, { paths: ["a.txt"] });
    fixture.git("rm", "-q", "a.txt");

    expect(indexLines(workspace.repo)).toEqual(gitIndexLines(fixture));
    expect(lsFiles(workspace.repo)).toEqual(["b.txt"]);
    expect(workspace.worktree.stat("/a.txt")).toBeNull();
  });

  it("hashes through the former 65th range read for add and rm", () => {
    const workspace = makeRepo("/");
    const bytes = new Uint8Array(64 * 64 * 1024 + 1);
    bytes[0] = 1;
    bytes[bytes.length - 1] = 2;
    workspace.worktree.writeFile("/large.bin", bytes);
    const worktree = new CountingWorktree(workspace.worktree);

    add(workspace.repo, worktree, { paths: ["large.bin"] });

    const expectedOid = hashObject("blob", bytes);
    expect(worktree.rangeReads).toBe(130);
    expect(workspace.repo.checkout.indexGet("large.bin")?.oid).toBe(expectedOid);

    const entry = workspace.repo.checkout.indexGet("large.bin");
    if (entry === null) throw new Error("large-file index entry is missing");
    workspace.repo.checkout.indexPut({ ...entry, mtime: null, ino: null, rev: null });
    worktree.rangeReads = 0;

    rm(workspace.repo, worktree, { paths: ["large.bin"], cached: true });

    expect(worktree.rangeReads).toBe(65);
    expect(workspace.repo.checkout.indexGet("large.bin")).toBeNull();
    expect(workspace.worktree.stat("/large.bin")?.size).toBe(bytes.length);
  });

  it("hashes aggregate bytes beyond the former add and rm work ceilings", () => {
    const workspace = makeRepo("/");
    const exact = new Uint8Array(32 * 1024 * 1024);
    const plusOne = new Uint8Array(32 * 1024 * 1024 + 1);
    exact[0] = 1;
    plusOne[plusOne.length - 1] = 2;
    workspace.worktree.writeFiles([
      { path: "/a.bin", bytes: exact },
      { path: "/b.bin", bytes: plusOne },
    ]);

    add(workspace.repo, workspace.worktree, { paths: [], all: true, force: true });
    for (const path of ["a.bin", "b.bin"]) {
      const entry = workspace.repo.checkout.indexGet(path);
      if (entry === null) throw new Error(`missing ${path} index entry`);
      workspace.repo.checkout.indexPut({ ...entry, size: null, mtime: null, ino: null, rev: null });
    }

    rm(workspace.repo, workspace.worktree, { paths: ["."], cached: true, recursive: true });

    expect(workspace.repo.checkout.indexEntries()).toEqual([]);
    expect(workspace.worktree.stat("/a.bin")?.size).toBe(exact.length);
    expect(workspace.worktree.stat("/b.bin")?.size).toBe(plusOne.length);
  });

  it("continues worktree safety hashing through the former 17th batch", () => {
    const workspace = makeRepo("/");
    const bytes = utf8.encode("x\n");
    const oid = workspace.repo.store.write("blob", bytes);
    const paths = Array.from(
      { length: 16_001 },
      (_, index) => `/f${index.toString().padStart(5, "0")}.txt`,
    );
    workspace.worktree.writeFiles(paths.map((path) => ({ path, bytes })));

    const scanned: ScanEntry[] = [];
    for (;;) {
      const after = scanned.at(-1)?.path;
      const page = workspace.worktree.scan("/", {
        filesOnly: true,
        limit: 1_000,
        ...(after === undefined ? {} : { after }),
      });
      scanned.push(...page);
      if (page.length < 1_000) break;
    }
    expect(scanned).toHaveLength(paths.length);
    workspace.repo.checkout.indexReplace(
      scanned.map((stat, index) => ({
        path: stat.path.slice(1),
        stage: 0,
        mode: 0o100644,
        oid,
        size: stat.size,
        mtime: index % 1_000 === 0 ? null : stat.mtime,
        ino: stat.ino,
        rev: stat.rev,
      })),
    );
    const worktree = new CountingWorktree(workspace.worktree);

    rm(workspace.repo, worktree, { paths: ["."], cached: true, recursive: true });

    expect(worktree.bulkReadPaths).toHaveLength(17);
    expect(workspace.repo.checkout.indexEntries()).toEqual([]);
    expect(workspace.worktree.scan("/", { filesOnly: true, limit: 1 })).toHaveLength(1);
  });

  it("keeps cached removals in the working tree", () => {
    const fixture = newFixture();
    const workspace = makeRepo("/");
    writeBoth(workspace, fixture, "a.txt", "a\n");
    writeBoth(workspace, fixture, "b.txt", "b\n");
    add(workspace.repo, workspace.worktree, { paths: ["."] });
    fixture.git("add", ".");

    rm(workspace.repo, workspace.worktree, { paths: ["a.txt"], cached: true });
    fixture.git("rm", "--cached", "-q", "a.txt");

    expect(indexLines(workspace.repo)).toEqual(gitIndexLines(fixture));
    expect(workspace.worktree.stat("/a.txt")).not.toBeNull();
  });

  it("matches Git's HEAD/index/worktree safety matrix", async () => {
    const cases: Array<{
      name: string;
      stage?: string;
      worktree?: string;
      missing?: boolean;
      cached?: boolean;
      succeeds: boolean;
    }> = [
      { name: "staged", stage: "index\n", succeeds: false },
      { name: "worktree", worktree: "worktree\n", succeeds: false },
      { name: "both", stage: "index\n", worktree: "worktree\n", succeeds: false },
      { name: "already missing", missing: true, succeeds: true },
      { name: "staged then missing", stage: "index\n", missing: true, succeeds: true },
      { name: "cached staged", stage: "index\n", cached: true, succeeds: true },
      { name: "cached worktree", worktree: "worktree\n", cached: true, succeeds: true },
      {
        name: "cached staged then missing",
        stage: "index\n",
        missing: true,
        cached: true,
        succeeds: true,
      },
      {
        name: "cached both",
        stage: "index\n",
        worktree: "worktree\n",
        cached: true,
        succeeds: false,
      },
    ];

    for (const scenario of cases) {
      const fixture = newFixture();
      fixture.write("file.txt", "head\n");
      fixture.commit("base");
      const workspace = await clonedFrom(fixture);
      if (scenario.stage !== undefined) {
        writeBoth(workspace, fixture, "file.txt", scenario.stage);
        add(workspace.repo, workspace.worktree, { paths: ["file.txt"] });
        fixture.git("add", "file.txt");
      }
      if (scenario.worktree !== undefined) {
        writeBoth(workspace, fixture, "file.txt", scenario.worktree);
      }
      if (scenario.missing === true) removeBoth(workspace, fixture, "file.txt");

      const gitArgs = scenario.cached ? ["--cached", "-q", "file.txt"] : ["-q", "file.txt"];
      if (scenario.succeeds) {
        rm(workspace.repo, workspace.worktree, {
          paths: ["file.txt"],
          cached: scenario.cached,
        });
        fixture.git("rm", ...gitArgs);
        expect(indexLines(workspace.repo), scenario.name).toEqual(gitIndexLines(fixture));
      } else {
        expect(
          () =>
            rm(workspace.repo, workspace.worktree, {
              paths: ["file.txt"],
              cached: scenario.cached,
            }),
          scenario.name,
        ).toThrow(expect.objectContaining({ code: "EUNSAFEREMOVE" }));
        expect(() => fixture.git("rm", ...gitArgs), scenario.name).toThrow();
        expect(lsFiles(workspace.repo), scenario.name).toEqual(["file.txt"]);
        expect(workspace.worktree.stat("/file.txt"), scenario.name).not.toBeNull();
      }
    }
  });

  it("allows a newly staged missing path and requires force while it exists", () => {
    const fixture = newFixture();
    const workspace = makeRepo("/");
    writeBoth(workspace, fixture, "new.txt", "new\n");
    add(workspace.repo, workspace.worktree, { paths: ["new.txt"] });
    fixture.git("add", "new.txt");

    expect(() => rm(workspace.repo, workspace.worktree, { paths: ["new.txt"] })).toThrow(
      expect.objectContaining({ code: "EUNSAFEREMOVE" }),
    );
    expect(() => fixture.git("rm", "-q", "new.txt")).toThrow();

    removeBoth(workspace, fixture, "new.txt");
    rm(workspace.repo, workspace.worktree, { paths: ["new.txt"] });
    fixture.git("rm", "-q", "new.txt");
    expect(indexLines(workspace.repo)).toEqual(gitIndexLines(fixture));

    const cachedFixture = newFixture();
    const cached = makeRepo("/");
    writeBoth(cached, cachedFixture, "new.txt", "new\n");
    add(cached.repo, cached.worktree, { paths: ["new.txt"] });
    cachedFixture.git("add", "new.txt");
    removeBoth(cached, cachedFixture, "new.txt");

    rm(cached.repo, cached.worktree, { paths: ["new.txt"], cached: true });
    cachedFixture.git("rm", "--cached", "-q", "new.txt");
    expect(indexLines(cached.repo)).toEqual(gitIndexLines(cachedFixture));

    const forcedFixture = newFixture();
    const forced = makeRepo("/");
    writeBoth(forced, forcedFixture, "new.txt", "new\n");
    add(forced.repo, forced.worktree, { paths: ["new.txt"] });
    forcedFixture.git("add", "new.txt");

    rm(forced.repo, forced.worktree, { paths: ["new.txt"], force: true });
    forcedFixture.git("rm", "-fq", "new.txt");
    expect(indexLines(forced.repo)).toEqual(gitIndexLines(forcedFixture));
    expect(forced.worktree.stat("/new.txt")).toBeNull();
  });

  it("requires recursive for directories and prunes only empty parents", async () => {
    const fixture = newFixture();
    fixture.write("dir/tracked.txt", "tracked\n");
    fixture.write("gone/nested/tracked.txt", "gone\n");
    fixture.commit("base");
    fixture.write("dir/untracked.txt", "untracked\n");
    const workspace = await clonedFrom(fixture);
    writeBoth(workspace, fixture, "dir/untracked.txt", "untracked\n");

    expect(() => rm(workspace.repo, workspace.worktree, { paths: ["dir", "unmatched"] })).toThrow(
      expect.objectContaining({ code: "EISDIR" }),
    );
    expect(() => fixture.git("rm", "-q", "--", "dir", "unmatched")).toThrow(/not removing 'dir'/);
    expect(() => rm(workspace.repo, workspace.worktree, { paths: ["unmatched", "dir"] })).toThrow(
      expect.objectContaining({ code: "EPATHSPEC" }),
    );
    expect(() => fixture.git("rm", "-q", "--", "unmatched", "dir")).toThrow(/pathspec 'unmatched'/);

    rm(workspace.repo, workspace.worktree, { paths: ["dir", "gone/"], recursive: true });
    fixture.git("rm", "-qr", "--", "dir", "gone/");

    expect(indexLines(workspace.repo)).toEqual(gitIndexLines(fixture));
    expect(workspace.worktree.stat("/gone")).toBeNull();
    expect(workspace.worktree.stat("/dir")?.type).toBe("dir");
    expect(utf8Decoder.decode(workspace.worktree.readFile("/dir/untracked.txt"))).toBe(
      "untracked\n",
    );
  });

  it("refuses an indexed file replaced by a working-tree directory", async () => {
    const cases = [
      { name: "plain", options: {}, git: [] },
      { name: "recursive", options: { recursive: true }, git: ["-r"] },
      {
        name: "recursive force",
        options: { recursive: true, force: true },
        git: ["-r", "-f"],
      },
    ];
    for (const scenario of cases) {
      const fixture = newFixture();
      fixture.write("file", "tracked\n");
      fixture.commit("base");
      const workspace = await clonedFrom(fixture);
      removeBoth(workspace, fixture, "file");
      writeBoth(workspace, fixture, "file/untracked.txt", "untracked\n");

      expect(
        () =>
          rm(workspace.repo, workspace.worktree, {
            paths: ["file"],
            ...scenario.options,
          }),
        scenario.name,
      ).toThrow(expect.objectContaining({ code: "EISDIR" }));
      expect(() => fixture.git("rm", "-q", ...scenario.git, "--", "file"), scenario.name).toThrow();
      expect(lsFiles(workspace.repo), scenario.name).toEqual(["file"]);
      expect(workspace.worktree.stat("/file/untracked.txt"), scenario.name).not.toBeNull();
    }
  });

  it("preserves whitespace and terminal-slash pathspec semantics", async () => {
    const fixture = newFixture();
    fixture.write(" file ", "spaces\n");
    fixture.write("file", "plain\n");
    fixture.commit("base");
    const workspace = await clonedFrom(fixture);

    rm(workspace.repo, workspace.worktree, { paths: [" file "] });
    fixture.git("rm", "-q", "--", " file ");
    expect(indexLines(workspace.repo)).toEqual(gitIndexLines(fixture));
    expect(workspace.worktree.stat("/ file ")).toBeNull();

    expect(() =>
      rm(workspace.repo, workspace.worktree, { paths: ["file/"], recursive: true }),
    ).toThrow(expect.objectContaining({ code: "EPATHSPEC" }));
    expect(() => fixture.git("rm", "-qr", "--", "file/")).toThrow(/pathspec 'file\/'/);
    expect(lsFiles(workspace.repo)).toEqual(["file"]);
    expect(workspace.worktree.stat("/file")).not.toBeNull();
  });

  it("hashes authoritative bytes instead of trusting blob-id mappings", async () => {
    const fixture = newFixture();
    fixture.write("file.txt", "head\n");
    fixture.commit("base");
    const workspace = await clonedFrom(fixture);
    const entry = workspace.repo.checkout.indexGet("file.txt");
    if (entry === null) throw new Error("fixture index entry is missing");
    const forgedContentId = utf8.encode("forged-content-id");
    workspace.worktree.writeFiles([
      {
        path: "/file.txt",
        bytes: utf8.encode("different\n"),
        contentId: forgedContentId,
      },
    ]);
    workspace.repo.store.upsertBlobIds([{ contentId: forgedContentId, oid: entry.oid }]);

    expect(() => rm(workspace.repo, workspace.worktree, { paths: ["file.txt"] })).toThrow(
      expect.objectContaining({ code: "EUNSAFEREMOVE" }),
    );

    expect(lsFiles(workspace.repo)).toEqual(["file.txt"]);
    expect(utf8Decoder.decode(workspace.worktree.readFile("/file.txt"))).toBe("different\n");
  });

  it("removes symlinks without following their targets", async () => {
    const fixture = newFixture();
    fixture.write("target.txt", "target\n");
    fixture.symlink("target.txt", "link");
    fixture.commit("base");
    const workspace = await clonedFrom(fixture);

    rm(workspace.repo, workspace.worktree, { paths: ["link"] });
    fixture.git("rm", "-q", "link");

    expect(indexLines(workspace.repo)).toEqual(gitIndexLines(fixture));
    expect(workspace.worktree.stat("/link")).toBeNull();
    expect(utf8Decoder.decode(workspace.worktree.readFile("/target.txt"))).toBe("target\n");
  });

  it("hashes long symlink targets in bounded rm windows and reports pathspec errors first", () => {
    const workspace = makeRepo("/");
    const target = "x".repeat(17_000);
    const paths = Array.from(
      { length: 1_001 },
      (_, index) => `link${index.toString().padStart(4, "0")}`,
    );
    workspace.worktree.writeFiles(paths.map((path) => ({ path: `/${path}`, target })));
    workspace.repo.checkout.indexReplace(
      paths.map((path) => ({
        path,
        stage: 0,
        mode: 0o120000,
        oid: hashObject("blob", utf8.encode(target)),
        size: null,
        mtime: null,
        ino: null,
      })),
    );
    workspace.worktree.writeFiles([{ path: "/link0000", target: "different" }]);

    expect(() =>
      rm(workspace.repo, workspace.worktree, {
        paths: [".", "missing"],
        recursive: true,
        cached: true,
      }),
    ).toThrow(expect.objectContaining({ code: "EPATHSPEC" }));
    expect(() =>
      rm(workspace.repo, workspace.worktree, { paths: ["."], recursive: true, cached: true }),
    ).toThrow(expect.objectContaining({ code: "EUNSAFEREMOVE" }));
    expect(workspace.repo.checkout.indexEntries()).toHaveLength(paths.length);

    workspace.worktree.writeFiles([{ path: "/link0000", target }]);
    rm(workspace.repo, workspace.worktree, { paths: ["."], recursive: true, cached: true });
    expect(workspace.repo.checkout.indexEntries()).toEqual([]);
    expect(workspace.worktree.readlink("/link0000")).toBe(target);
  });

  it("removes unmerged stages as a conflict resolution", () => {
    const workspace = makeRepo("/");
    writeWorkFile(workspace, "/conflict.txt", "conflict\n");
    for (const stage of [1, 2, 3]) {
      workspace.repo.checkout.indexPut({
        path: "conflict.txt",
        stage,
        mode: 0o100644,
        oid: String(stage).repeat(40),
        size: null,
        mtime: null,
        ino: null,
      });
    }

    rm(workspace.repo, workspace.worktree, { paths: ["conflict.txt"] });

    expect(workspace.repo.checkout.indexEntries()).toEqual([]);
    expect(workspace.worktree.stat("/conflict.txt")).toBeNull();
  });

  it("rolls filesystem and index removal back together", async () => {
    const fixture = newFixture();
    fixture.write("file.txt", "content\n");
    fixture.commit("base");
    const workspace = await clonedFrom(fixture);
    workspace.storage.db.exec(`CREATE TRIGGER fail_rm_index
      BEFORE DELETE ON git_index BEGIN SELECT RAISE(ABORT, 'injected index failure'); END`);

    expect(() => rm(workspace.repo, workspace.worktree, { paths: ["file.txt"] })).toThrow(
      /injected index failure/,
    );

    expect(lsFiles(workspace.repo)).toEqual(["file.txt"]);
    expect(utf8Decoder.decode(workspace.worktree.readFile("/file.txt"))).toBe("content\n");
  });

  it("passes an oversized singleton removal through to the filesystem", () => {
    const root = `/root-${"x".repeat(1_000_000)}`;
    const workspace = makeRepo(root);
    const path = "file.txt";
    writeWorkFile(workspace, `${root}/${path}`, "content\n");
    add(workspace.repo, workspace.worktree, { paths: [path], force: true });

    rm(workspace.repo, workspace.worktree, { paths: [path], force: true });

    expect(workspace.repo.checkout.indexGet(path)).toBeNull();
    expect(workspace.worktree.stat(`${root}/${path}`)).toBeNull();
  });

  it("reports a pathspec that is not in the index", () => {
    const workspace = makeRepo("/");
    writeWorkFile(workspace, "/a.txt", "a\n");
    expect(() => rm(workspace.repo, workspace.worktree, { paths: ["a.txt"] })).toThrow(
      /pathspec 'a.txt' did not match any files/,
    );
  });

  it("bounds pathspec count and path length without a component byte ceiling", () => {
    const workspace = makeRepo("/");
    writeWorkFile(workspace, "/file.txt", "content\n");
    add(workspace.repo, workspace.worktree, { paths: ["file.txt"] });
    const assertUnchanged = (): void => {
      expect(lsFiles(workspace.repo)).toEqual(["file.txt"]);
      expect(utf8Decoder.decode(workspace.worktree.readFile("/file.txt"))).toBe("content\n");
    };

    expect(() =>
      rm(workspace.repo, workspace.worktree, {
        paths: Array.from({ length: 10_001 }, () => "file.txt"),
        force: true,
      }),
    ).toThrow(expect.objectContaining({ code: "E2BIG" }));
    expect(() =>
      rm(workspace.repo, workspace.worktree, {
        paths: [`unmatchable-${"z".repeat(8_192)}`],
        force: true,
      }),
    ).toThrow(expect.objectContaining({ code: "E2BIG" }));
    assertUnchanged();

    const longPath = `long-${"x".repeat(2_201)}`;
    writeWorkFile(workspace, `/${longPath}`, "long\n");
    const sourceStatements: number[] = [];
    add(
      workspace.repo,
      workspace.worktree,
      { paths: [longPath] },
      nativeAddContext(workspace, sourceStatements),
    );
    expect(sourceStatements).toEqual([4]);
    expect(workspace.repo.checkout.indexGet(longPath)).not.toBeNull();
    rm(workspace.repo, workspace.worktree, { paths: [longPath], cached: true, force: true });
    expect(workspace.repo.checkout.indexGet(longPath)).toBeNull();
    assertUnchanged();

    const suffix = "y".repeat(2_080);
    expect(() =>
      rm(workspace.repo, workspace.worktree, {
        paths: Array.from(
          { length: 4_000 },
          (_, index) => `p${index.toString().padStart(4, "0")}-${suffix}`,
        ),
        force: true,
      }),
    ).toThrow(expect.objectContaining({ code: "EPATHSPEC" }));
    assertUnchanged();
  });

  it("bounds derived rm directories before changing the index", () => {
    const workspace = makeRepo("/");
    const oid = workspace.repo.store.write("blob", utf8.encode("content\n"));
    const entries = Array.from({ length: 101 }, (_, group) => ({
      path: `${group.toString().padStart(3, "0")}/${Array.from(
        { length: 100 },
        (_, depth) => `d${depth}`,
      ).join("/")}/file`,
      stage: 0,
      mode: 0o100644,
      oid,
      size: null,
      mtime: null,
      ino: null,
    }));
    workspace.repo.checkout.indexReplace(entries);

    expect(() =>
      rm(workspace.repo, workspace.worktree, {
        paths: ["."],
        recursive: true,
        force: true,
      }),
    ).toThrow(expect.objectContaining({ code: "E2BIG" }));
    expect(workspace.repo.checkout.indexEntries()).toHaveLength(entries.length);

    // The cap is reported only after Git's own pathspec and safety errors.
    expect(() =>
      rm(workspace.repo, workspace.worktree, {
        paths: [".", "missing"],
        recursive: true,
        force: true,
      }),
    ).toThrow(expect.objectContaining({ code: "EPATHSPEC" }));
    writeWorkFile(workspace, "/zz-unsafe.txt", "changed\n");
    workspace.repo.checkout.indexPut({
      path: "zz-unsafe.txt",
      stage: 0,
      mode: 0o100644,
      oid,
      size: null,
      mtime: null,
      ino: null,
    });
    expect(() => rm(workspace.repo, workspace.worktree, { paths: ["."], recursive: true })).toThrow(
      expect.objectContaining({ code: "EUNSAFEREMOVE" }),
    );
    expect(workspace.repo.checkout.indexEntries()).toHaveLength(entries.length + 1);
  });

  it("removes a conflict split across selected index pages", () => {
    const workspace = makeRepo("/");
    const oid = workspace.repo.store.write("blob", utf8.encode("content\n"));
    const entries = Array.from({ length: 999 }, (_, index) => ({
      path: `f${index.toString().padStart(4, "0")}`,
      stage: 0,
      mode: 0o100644,
      oid,
      size: null,
      mtime: null,
      ino: null,
    }));
    workspace.repo.checkout.indexReplace([
      ...entries,
      ...[1, 2, 3].map((stage) => ({
        path: "z-conflict",
        stage,
        mode: 0o100644,
        oid,
        size: null,
        mtime: null,
        ino: null,
      })),
    ]);

    rm(workspace.repo, workspace.worktree, {
      paths: ["."],
      cached: true,
      force: true,
      recursive: true,
    });
    expect(workspace.repo.checkout.indexEntries()).toEqual([]);
  });
});

describe("reset", () => {
  it("unstages only the paths selected by a default glob", async () => {
    const fixture = newFixture();
    fixture.write("src/a.ts", "old\n");
    fixture.write("src/nested/b.ts", "old\n");
    fixture.write("src/c.txt", "old\n");
    fixture.commit("base");
    const workspace = await clonedFrom(fixture);
    for (const path of ["src/a.ts", "src/nested/b.ts", "src/c.txt"]) {
      writeBoth(workspace, fixture, path, "new\n");
    }
    add(workspace.repo, workspace.worktree, { all: true, paths: [] });
    fixture.git("add", "-A");

    reset(workspace.context, workspace.repo, workspace.worktree, { paths: ["src/*.ts"] });
    fixture.git("reset", "-q", "--", "src/*.ts");
    expect(indexLines(workspace.repo)).toEqual(gitIndexLines(fixture));
  });
  it("resets listed paths back to HEAD and leaves the working tree alone", async () => {
    const fixture = newFixture();
    fixture.write("a.txt", "a\n");
    fixture.write("b.txt", "b\n");
    fixture.commit("first");
    const workspace = await clonedFrom(fixture);

    writeBoth(workspace, fixture, "a.txt", "a changed\n");
    writeBoth(workspace, fixture, "c.txt", "c\n");
    add(workspace.repo, workspace.worktree, { paths: [], all: true });
    fixture.git("add", "-A");

    reset(workspace.context, workspace.repo, workspace.worktree, { paths: ["a.txt"] });
    fixture.git("reset", "-q", "--", "a.txt");

    expect(indexLines(workspace.repo)).toEqual(gitIndexLines(fixture));
    expect(utf8Decoder.decode(workspace.worktree.readFile("/a.txt"))).toBe("a changed\n");
  });

  it("unstages everything when called bare", async () => {
    const fixture = newFixture();
    fixture.write("a.txt", "a\n");
    fixture.commit("first");
    const workspace = await clonedFrom(fixture);

    writeBoth(workspace, fixture, "a.txt", "a changed\n");
    writeBoth(workspace, fixture, "c.txt", "c\n");
    add(workspace.repo, workspace.worktree, { paths: [], all: true });
    fixture.git("add", "-A");

    reset(workspace.context, workspace.repo, workspace.worktree, {});
    fixture.git("reset", "-q");

    expect(indexLines(workspace.repo)).toEqual(gitIndexLines(fixture));
    expect(lsFiles(workspace.repo)).toEqual(["a.txt"]);
    expect(workspace.worktree.stat("/c.txt")).not.toBeNull();
  });

  it("hard reset restores a deleted file and drops an added one", async () => {
    const fixture = newFixture();
    fixture.write("a.txt", "a\n");
    fixture.write("b.txt", "b\n");
    fixture.commit("first");
    const workspace = await clonedFrom(fixture);

    removeBoth(workspace, fixture, "a.txt");
    writeBoth(workspace, fixture, "c.txt", "c\n");
    add(workspace.repo, workspace.worktree, { paths: [], all: true });
    fixture.git("add", "-A");

    reset(workspace.context, workspace.repo, workspace.worktree, { hard: true });
    fixture.git("reset", "--hard", "-q");

    expect(indexLines(workspace.repo)).toEqual(gitIndexLines(fixture));
    expect(utf8Decoder.decode(workspace.worktree.readFile("/a.txt"))).toBe("a\n");
    expect(workspace.worktree.stat("/c.txt")).toBeNull();
  });

  it("hard reset to a ref moves the current branch", async () => {
    const fixture = newFixture();
    fixture.write("a.txt", "one\n");
    fixture.commit("first");
    fixture.write("a.txt", "two\n");
    fixture.write("b.txt", "b\n");
    fixture.commit("second");
    const workspace = await clonedFrom(fixture);

    reset(workspace.context, workspace.repo, workspace.worktree, {
      hard: true,
      ref: "HEAD~1",
    });
    fixture.git("reset", "--hard", "-q", "HEAD~1");

    expect(workspace.repo.resolveRef("refs/heads/main")).toBe(fixture.git("rev-parse", "HEAD"));
    expect(indexLines(workspace.repo)).toEqual(gitIndexLines(fixture));
    expect(utf8Decoder.decode(workspace.worktree.readFile("/a.txt"))).toBe("one\n");
    expect(workspace.worktree.stat("/b.txt")).toBeNull();
  });
});

describe("cost", () => {
  class BulkOnlyWorktree extends CountingWorktree {
    override stat(path: string): never {
      throw new Error(`scalar stat is forbidden during add: ${path}`);
    }

    override readFile(path: string): never {
      throw new Error(`scalar readFile is forbidden during add: ${path}`);
    }

    override readlink(path: string): never {
      throw new Error(`scalar readlink is forbidden during add: ${path}`);
    }
  }

  it("streams add all past the former whole-index threshold", () => {
    const workspace = makeRepo("/");
    const original = utf8.encode("original\n");
    const modified = utf8.encode("modified\n");
    const resolved = utf8.encode("resolved\n");
    const fresh = utf8.encode("fresh\n");
    const originalOid = workspace.repo.store.write("blob", original);
    const paths = Array.from(
      { length: 30_000 },
      (_, index) => `tracked/f${index.toString().padStart(5, "0")}-${"x".repeat(24)}.txt`,
    );
    workspace.worktree.writeFiles(paths.map((path) => ({ path: `/${path}`, bytes: original })));
    const stats = new Map(
      workspace.worktree
        .scan("/", { filesOnly: true, limit: paths.length + 1 })
        .map((entry) => [entry.path.slice(1), entry]),
    );
    const conflictOrdinal = 999;
    const conflictPath = paths[conflictOrdinal];
    if (conflictPath === undefined) throw new Error("add-all conflict path is missing");
    workspace.repo.checkout.indexReplace(
      paths.flatMap((path, ordinal) => {
        const stat = stats.get(path);
        if (stat === undefined) throw new Error(`missing add-all scale path: ${path}`);
        const entry = {
          path,
          stage: 0,
          mode: 0o100644,
          oid: originalOid,
          size: stat.size,
          mtime: stat.mtime,
          ino: stat.ino,
          rev: stat.rev,
        };
        return ordinal === conflictOrdinal
          ? [1, 2, 3].map((stage) => ({ ...entry, stage }))
          : [entry];
      }),
    );
    const formerlyModeledBytes = paths.reduce(
      (bytes, path) => bytes + 256 + (48 + path.length * 2) + (48 + originalOid.length * 2) + 96,
      0,
    );
    expect(formerlyModeledBytes).toBeGreaterThan(16 * 1024 * 1024);

    workspace.tick(60_000);
    const deletedPath = paths[1];
    const newPath = "zzzz-new.txt";
    if (deletedPath === undefined) throw new Error("add-all scale paths are missing");
    const modifiedPaths = paths
      .slice(0, 1_200)
      .filter((path) => path !== deletedPath && path !== conflictPath);
    const modifiedSet = new Set(modifiedPaths);
    expect(modifiedPaths.length).toBeGreaterThan(1_000);
    workspace.worktree.writeFiles([
      ...modifiedPaths.map((path) => ({ path: `/${path}`, bytes: modified })),
      { path: `/${conflictPath}`, bytes: resolved },
      { path: `/${newPath}`, bytes: fresh },
    ]);
    workspace.worktree.removeFiles([`/${deletedPath}`]);
    const worktree = new BulkOnlyWorktree(workspace.worktree);

    add(workspace.repo, worktree, { paths: [], all: true });

    const modifiedOid = hashObject("blob", modified);
    const resolvedOid = hashObject("blob", resolved);
    const freshOid = hashObject("blob", fresh);
    const expected = [newPath, ...paths.filter((path) => path !== deletedPath)]
      .sort(comparePaths)
      .map((path) => ({
        path,
        oid:
          path === conflictPath
            ? resolvedOid
            : modifiedSet.has(path)
              ? modifiedOid
              : path === newPath
                ? freshOid
                : originalOid,
      }));
    const actual = workspace.repo.checkout.indexEntries();
    expect(actual.filter((entry) => entry.path === newPath)).toHaveLength(1);
    expect(actual.filter((entry) => entry.path === conflictPath)).toEqual([
      expect.objectContaining({ stage: 0, oid: resolvedOid }),
    ]);
    expect(actual.every((entry) => entry.stage === 0)).toBe(true);
    expect(actual.map((entry) => entry.path)).toEqual(
      actual.map((entry) => entry.path).sort(comparePaths),
    );
    expect(actual.map((entry) => ({ path: entry.path, oid: entry.oid }))).toEqual(expected);
    expect(worktree.bulkReadPaths).toEqual(
      [...modifiedPaths, conflictPath, newPath].sort(comparePaths).map((path) => `/${path}`),
    );
  });

  it("stages 9,329 files and exactly 1,000 changes through bounded bulk calls", () => {
    const workspace = makeRepo("/");
    const original = utf8.encode("original\n");
    const paths = Array.from({ length: 9_329 }, (_, index) => {
      const directory = index % 3_346;
      const generation = Math.floor(index / 3_346);
      return `/d${directory.toString().padStart(4, "0")}/f${generation
        .toString()
        .padStart(4, "0")}.txt`;
    });
    workspace.worktree.writeFiles(paths.map((path) => ({ path, bytes: original })));
    const worktree = new BulkOnlyWorktree(workspace.worktree);

    workspace.storage.resetCounters();
    add(workspace.repo, worktree, { paths: [], all: true });
    const first = workspace.storage.statementCount;
    expect(workspace.repo.checkout.indexEntries()).toHaveLength(paths.length);
    expect(first).toBeLessThan(1_000);
    expect(worktree.bulkReadPaths).toHaveLength(paths.length);

    workspace.tick(60_000);
    const changed = paths.slice(0, 1_000);
    workspace.worktree.writeFiles(
      changed.map((path) => ({ path, bytes: utf8.encode("changed\n") })),
    );
    worktree.bulkReadPaths.length = 0;

    workspace.storage.resetCounters();
    add(workspace.repo, worktree, { paths: [], all: true });
    const second = workspace.storage.statementCount;

    expect(second).toBeLessThan(1_000);
    expect(worktree.bulkReadPaths).toHaveLength(changed.length);
    expect(new Set(worktree.bulkReadPaths)).toEqual(new Set(changed));
    const changedOid = hashObject("blob", utf8.encode("changed\n"));
    const stagedChanged = workspace.repo.checkout
      .indexEntries()
      .filter((entry) => entry.oid === changedOid)
      .map((entry) => `/${entry.path}`);
    expect(stagedChanged).toHaveLength(changed.length);
    expect(new Set(stagedChanged)).toEqual(new Set(changed));

    workspace.storage.resetCounters();
    rm(workspace.repo, worktree, { paths: ["."], force: true, recursive: true });
    expect(workspace.storage.statementCount).toBeLessThan(1_000);
    expect(workspace.repo.checkout.indexEntries()).toEqual([]);
    expect(workspace.worktree.scan("/", { filesOnly: true, limit: 1 })).toEqual([]);
  });

  it("stages 100 explicit paths without retaining an oversized index", () => {
    const workspace = makeRepo("/");
    const original = utf8.encode("original\n");
    const changed = utf8.encode("changed\n");
    const originalOid = workspace.repo.store.write("blob", original);
    const paths = Array.from(
      { length: 24_252 },
      (_, index) => `f${index.toString().padStart(5, "0")}.txt`,
    );
    workspace.repo.checkout.indexReplace(
      paths.map((path) => ({
        path,
        stage: 0,
        mode: 0o100644,
        oid: originalOid,
        size: original.length,
        mtime: null,
        ino: null,
      })),
    );
    const selected = paths.slice(0, 100);
    workspace.worktree.writeFiles(selected.map((path) => ({ path: `/${path}`, bytes: changed })));

    workspace.storage.resetCounters();
    add(workspace.repo, workspace.worktree, { paths: selected });

    expect(workspace.storage.statementCount).toBeLessThan(1_000);
    const changedOid = hashObject("blob", changed);
    expect(
      selected.every((path) => workspace.repo.checkout.indexGet(path)?.oid === changedOid),
    ).toBe(true);
    expect(workspace.repo.checkout.indexGet(paths[100] ?? "")?.oid).toBe(originalOid);
  });

  it("selects 100 exact files from 24,252 native rows without general source scans", () => {
    const fixture = newFixture();
    const workspace = makeRepo("/");
    const original = "original\n";
    const changed = "changed\n";
    const originalBytes = utf8.encode(original);
    const changedBytes = utf8.encode(changed);
    const originalOid = workspace.repo.store.write("blob", originalBytes);
    const paths = Array.from({ length: 24_252 }, (_, index) => {
      const directory = Math.floor(index / 243);
      const file = index % 243;
      return `p${directory.toString().padStart(3, "0")}/f${file.toString().padStart(3, "0")}.ts`;
    });
    for (const path of paths) fixture.write(path, original);
    fixture.git("add", "-A");
    workspace.worktree.writeFiles(
      paths.map((path) => ({ path: `/${path}`, bytes: originalBytes })),
    );
    workspace.repo.checkout.indexReplace(
      paths.map((path) => ({
        path,
        stage: 0,
        mode: 0o100644,
        oid: originalOid,
        size: originalBytes.length,
        mtime: null,
        ino: null,
      })),
    );
    const selected = Array.from({ length: 100 }, (_, index) => paths[index * 243] ?? "");
    workspace.worktree.writeFiles(
      selected.map((path) => ({ path: `/${path}`, bytes: changedBytes })),
    );
    for (const path of selected) fixture.write(path, changed);
    const sourceStatements: number[] = [];
    const sourceRows: number[] = [];
    const ancestorStatements: number[] = [];
    const ancestorRows: number[] = [];
    const ancestorQueries: string[] = [];
    workspace.storage.histogram = new Map();
    workspace.storage.resetCounters();

    add(
      workspace.repo,
      new BulkOnlyWorktree(workspace.worktree),
      { paths: selected },
      nativeAddContext(
        workspace,
        sourceStatements,
        sourceRows,
        ancestorStatements,
        ancestorRows,
        ancestorQueries,
      ),
    );
    fixture.git("add", "--", ...selected);

    const queries = [...workspace.storage.histogram.keys()];
    expect(sourceStatements).toEqual([4]);
    expect(sourceRows).toEqual([202]);
    expect(ancestorStatements).toEqual([1]);
    expect(ancestorRows).toEqual([100]);
    expect(ancestorQueries).toHaveLength(1);
    const ancestorQuery = ancestorQueries[0];
    if (ancestorQuery === undefined) throw new Error("missing recorded ancestor query");
    expect(ancestorQuery).toContain("EXISTS");
    expect(queries.some((query) => query.startsWith("WITH wanted(path) AS"))).toBe(true);
    expect(queries.some((query) => query.startsWith("WITH wanted(relative) AS"))).toBe(true);
    expect(queries.some((query) => query.startsWith("WITH wanted(path, recursive)"))).toBe(false);
    expect(queries.some((query) => query.startsWith("WITH wanted(relative, recursive)"))).toBe(
      false,
    );
    expect(workspace.storage.statementCount).toBeLessThan(1_000);
    const witnesses = [...selected, paths[12_126] ?? "", paths.at(-1) ?? ""];
    const witnessSet = new Set(witnesses);
    expect(
      indexLines(workspace.repo).filter((line) => witnessSet.has(line.split("\t")[1] ?? "")),
    ).toEqual(fixture.git("ls-files", "-s", "--", ...witnesses).split("\n"));
    expect(workspace.repo.checkout.indexEntries()).toHaveLength(paths.length);
  });

  it.each([1, 100, 1_000])(
    "selects and stages %i explicit paths with flat source and bounded batch cost",
    (count) => {
      const workspace = makeRepo("/");
      const paths = Array.from(
        { length: count },
        (_, index) => `selected-${index.toString().padStart(4, "0")}.txt`,
      );
      workspace.worktree.writeFiles(
        paths.map((path) => ({ path: `/${path}`, bytes: utf8.encode("selected\n") })),
      );
      const unrelatedOid = workspace.repo.store.write("blob", utf8.encode("unrelated old\n"));
      workspace.repo.checkout.indexPut({
        path: "unrelated.txt",
        stage: 0,
        mode: 0o100644,
        oid: unrelatedOid,
        size: null,
        mtime: null,
        ino: null,
      });
      writeWorkFile(workspace, "/unrelated.txt", "unrelated changed\n");
      const worktree = new BulkOnlyWorktree(workspace.worktree);
      const sourceStatements: number[] = [];
      workspace.storage.resetCounters();
      add(workspace.repo, worktree, { paths }, nativeAddContext(workspace, sourceStatements));
      const statements = workspace.storage.statementCount;

      expect(sourceStatements).toEqual([4]);
      expect(statements).toBeLessThan(1_000);
      expect(worktree.bulkReadPaths).toHaveLength(count);
      expect(workspace.repo.checkout.indexGet("unrelated.txt")?.oid).toBe(unrelatedOid);
      const selectedOid = hashObject("blob", utf8.encode("selected\n"));
      expect(
        paths.every((path) => workspace.repo.checkout.indexGet(path)?.oid === selectedOid),
      ).toBe(true);
    },
  );

  it("falls back when the trusted exact and recursive merge reaches row 1001", () => {
    const workspace = makeRepo("/");
    const exactPaths = Array.from(
      { length: 500 },
      (_, index) => `exact-${index.toString().padStart(4, "0")}.txt`,
    );
    const nestedPaths = Array.from(
      { length: 500 },
      (_, index) => `nested/f${index.toString().padStart(4, "0")}.txt`,
    );
    const bytes = utf8.encode("selected\n");
    workspace.worktree.writeFiles(
      [...exactPaths, ...nestedPaths].map((path) => ({ path: `/${path}`, bytes })),
    );

    add(
      workspace.repo,
      workspace.worktree,
      { paths: [...exactPaths, "nested"] },
      {
        selectedPaths: createSqliteSparseCapability(workspace.database.db).selected,
        sparseWorkspace: createSqliteSparseCapability(workspace.database.db).workspace,
      },
    );

    expect(workspace.repo.checkout.indexEntries().map((entry) => entry.path)).toEqual([
      ...exactPaths,
      ...nestedPaths,
    ]);
  });

  it("streams the generic add fallback after the native selected result reaches row 1001", () => {
    const workspace = makeRepo("/");
    const paths = Array.from(
      { length: 1_000 },
      (_, index) => `overflow/f${index.toString().padStart(4, "0")}.txt`,
    );
    const bytes = utf8.encode("selected\n");
    workspace.worktree.writeFiles(paths.map((path) => ({ path: `/${path}`, bytes })));

    add(
      workspace.repo,
      workspace.worktree,
      { paths: ["overflow"] },
      { selectedPaths: createSqliteSparseCapability(workspace.database.db).selected },
    );

    expect(workspace.repo.checkout.indexEntries().map((entry) => entry.path)).toEqual(paths);
  });

  it("removes paths whose modeled footprint exceeded the former 16 MiB ceiling", () => {
    const workspace = makeRepo("/");
    const oid = workspace.repo.store.write("blob", utf8.encode("x\n"));
    const suffix = "x".repeat(2_000);
    const entries = Array.from({ length: 4_000 }, (_, index) => ({
      path: `f${index.toString().padStart(4, "0")}-${suffix}`,
      stage: 0,
      mode: 0o100644,
      oid,
      size: null,
      mtime: null,
      ino: null,
    }));
    workspace.repo.checkout.indexReplace(entries);

    rm(workspace.repo, workspace.worktree, {
      paths: ["."],
      cached: true,
      force: true,
      recursive: true,
    });

    expect(workspace.repo.checkout.indexEntries()).toEqual([]);
  });
});
