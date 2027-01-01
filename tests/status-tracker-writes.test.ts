// The status fast path trusts its marks, and a status rewrites only marks that
// changed. Every status here is compared with real Git, on a clock that stands
// still, so a file's time never shows that it changed.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Workspace } from "../packages/do/src/runtime/workspace.js";
import { createGit } from "../packages/git/src/client.js";
import { utf8 } from "../packages/git/src/common/bytes.js";
import { formatPorcelainV1 } from "../packages/git/src/index.js";
import { GitFixture } from "./helpers/git.js";
import { SqliteTestStorage } from "./helpers/storage.js";

const IDENTITY = { name: "Agent", email: "agent@example.com" };

const VIEWS = [
  ["--untracked-files=all", { untrackedFiles: "all" }],
  ["--untracked-files=normal", { untrackedFiles: "normal" }],
  ["--ignored", { includeIgnored: true }],
] as const;

/** One change made to a kompjutr workspace and to a real repository. */
class Pair {
  readonly storage = new SqliteTestStorage();
  readonly fixture = new GitFixture().init();
  #workspace = this.#open();

  #open(): Workspace {
    return new Workspace({
      storage: this.storage,
      git: createGit(),
      now: () => 1_577_836_800_000,
      defaultGitIdentity: IDENTITY,
    });
  }

  async init(): Promise<void> {
    this.#workspace.filesystem.mkdir("/work");
    await this.cli("init");
  }

  reopen(): void {
    this.#workspace = this.#open();
  }

  async cli(line: string): Promise<string> {
    const run = await this.#workspace.git.runCli({ argv: line.split(" "), cwd: "/work" });
    expect(run, line).toMatchObject({ exitCode: 0 });
    return run.stdout;
  }

  async git(line: string): Promise<void> {
    await this.cli(line);
    this.fixture.git(...line.split(" "));
  }

  write(path: string, text: string): void {
    const file = `/work/${path}`;
    const parent = file.slice(0, file.lastIndexOf("/"));
    this.#workspace.filesystem.mkdir(parent, { recursive: true });
    this.#workspace.filesystem.writeFile(file, utf8.encode(text));
    this.fixture.write(path, text);
  }

  remove(path: string): void {
    this.#workspace.filesystem.rm(`/work/${path}`, { force: true });
    this.fixture.remove(path);
  }

  /** Rows a command inserted, changed or deleted, as SQLite counts them. */
  async written(line: string): Promise<number> {
    const total = (): number => {
      const value: unknown = this.storage.db.prepare("SELECT total_changes() AS n").get()?.n;
      if (typeof value !== "number") throw new Error("no change count");
      return value;
    };
    const before = total();
    await this.cli(line);
    return total() - before;
  }

  async expectSameStatus(label: string): Promise<void> {
    for (const [option, options] of VIEWS) {
      const rows = await this.#workspace.git.status({ dir: "/work", ...options });
      expect(formatPorcelainV1(rows).trimEnd(), `${label} ${option}`).toBe(
        this.fixture.git("status", "--porcelain", option),
      );
    }
    expect(await this.written("status"), `${label}: a repeated status writes`).toBe(0);
  }
}

describe("status that writes only the difference", () => {
  let pair: Pair;

  beforeEach(async () => {
    pair = new Pair();
    await pair.init();
    pair.write(".gitignore", "*.log\nbuild/\n");
    for (const name of ["a", "b", "c", "dir/d", "dir/e"]) pair.write(`${name}.txt`, "one\n");
    await pair.git("add -A");
    await pair.git("commit -m base");
    await pair.expectSameStatus("clean");
  });

  afterEach(() => pair.fixture.dispose());

  it("follows a change of the same size and time, and the change back", async () => {
    pair.write("a.txt", "two\n");
    await pair.expectSameStatus("changed");
    pair.write("a.txt", "six\n");
    await pair.expectSameStatus("changed again");
    pair.write("a.txt", "one\n");
    await pair.expectSameStatus("changed back");

    pair.write("a.txt", "two\n");
    await pair.git("add a.txt");
    await pair.expectSameStatus("staged");
    pair.write("a.txt", "one\n");
    await pair.expectSameStatus("staged, file changed back");
    await pair.git("add a.txt");
    await pair.expectSameStatus("nothing staged");
  });

  it("keeps ignored files marked, and reports them once they are not ignored", async () => {
    for (let file = 0; file < 30; file++) pair.write(`build/${file}.o`, "object\n");
    pair.write("x.log", "log\n");
    await pair.expectSameStatus("ignored");
    pair.write("b.txt", "two\n");
    await pair.expectSameStatus("ignored, one changed");
    pair.write(".gitignore", "*.log\n");
    await pair.expectSameStatus("build is not ignored");
    pair.write(".gitignore", "*.log\nbuild/\n");
    await pair.expectSameStatus("build is ignored again");
    pair.remove("build/0.o");
    await pair.git("add -A");
    await pair.git("commit -m second");
    await pair.expectSameStatus("committed");
  });

  it("writes only the marks that changed", async () => {
    for (let file = 0; file < 200; file++) pair.write(`build/${file}.o`, "object\n");
    await pair.cli("status");
    pair.write("a.txt", "two\n");
    await pair.cli("status");
    pair.write("a.txt", "one\n");
    // The mark of a.txt goes, and its new content id is remembered.
    expect(await pair.written("status")).toBeLessThanOrEqual(3);
  });

  it("matches Git over a random sequence of changes", async () => {
    let state = 20_270_101;
    const random = (below: number): number => {
      state = Math.imul(state ^ (state >>> 15), 2_246_822_519) + 1;
      return ((state ^ (state >>> 13)) >>> 0) % below;
    };
    const paths = ["a.txt", "b.txt", "dir/d.txt", "dir/new.txt", "x.log", "build/out.o", "new.txt"];
    const texts = ["one\n", "two\n", "six\n"];
    for (let step = 0; step < 80; step++) {
      const path = paths[random(paths.length)] ?? "a.txt";
      const action = random(10);
      if (action < 5) pair.write(path, texts[random(texts.length)] ?? "one\n");
      else if (action < 7) pair.remove(path);
      else if (action === 7) await pair.git("add -A");
      else if (action === 8) await pair.git("reset --hard");
      else pair.reopen();
      await pair.expectSameStatus(`step ${step}: ${action} ${path}`);
    }
  });
});
