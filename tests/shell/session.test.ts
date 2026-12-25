// The persistent working directory, and the one thing that makes it worth a
// row rather than a field: it has to survive a Durable Object eviction.
import { describe, expect, it } from "vitest";
import { createFilesystem } from "../../packages/do/src/fs/filesystem.js";
import type { Filesystem } from "../../packages/do/src/fs/types.js";
import { empty } from "../../packages/do/src/shell/exec/bytes.js";
import { result } from "../../packages/do/src/shell/exec/context.js";
import { createShell, type Shell } from "../../packages/do/src/shell/index.js";
import {
  initializeShellSchema,
  ShellSession as PublishedSession,
} from "../fixtures/shell-0.1.10/session.mjs";
import { TestDatabase } from "../helpers/db.js";

const ENCODER = new TextEncoder();
function workspace(): Filesystem {
  const fs = createFilesystem(new TestDatabase(), { now: () => 1700000000000 });
  fs.writeFiles([
    { path: "/repo/src/alpha.ts", bytes: ENCODER.encode("alpha\n") },
    { path: "/repo/README.md", bytes: ENCODER.encode("readme\n") },
  ]);
  return fs;
}
describe("cwd persists", () => {
  it("carries across calls, so the cd prefix is not needed", async () => {
    const shell = createShell({ fs: workspace(), cwd: "/repo" });
    expect((await shell.run("cd src")).exitCode).toBe(0);
    expect(shell.cwd()).toBe("/repo/src");
    // The point of the whole thing: the next call is already there.
    expect((await shell.run("ls")).stdout).toBe("alpha.ts\n");
    expect((await shell.run("pwd")).stdout).toBe("/repo/src\n");
  });
  it("survives an eviction", async () => {
    const fs = workspace();
    const first = createShell({ fs, sessionId: "agent-1", cwd: "/repo" });
    await first.run("cd src");
    // Everything in memory is gone; only the database is left.
    const revived = createShell({ fs, sessionId: "agent-1", cwd: "/repo" });
    expect(revived.cwd()).toBe("/repo/src");
    expect((await revived.run("cat alpha.ts")).stdout).toBe("alpha\n");
  });
  it("keeps sessions apart", async () => {
    const fs = workspace();
    const one = createShell({ fs, sessionId: "agent-1", cwd: "/repo" });
    const two = createShell({ fs, sessionId: "agent-2", cwd: "/repo" });
    await one.run("cd src");
    expect(one.cwd()).toBe("/repo/src");
    expect(two.cwd()).toBe("/repo");
  });
  it("refuses to persist a directory that is not there", async () => {
    const shell = createShell({ fs: workspace(), cwd: "/repo" });
    expect((await shell.run("cd nowhere")).exitCode).toBe(1);
    expect(shell.cwd()).toBe("/repo");
    // A file is not a directory.
    expect((await shell.run("cd README.md")).exitCode).toBe(1);
    expect(shell.cwd()).toBe("/repo");
  });
  it("normalises the path it stores", async () => {
    const shell = createShell({ fs: workspace(), cwd: "/repo" });
    await shell.run("cd ./src/../src");
    expect(shell.cwd()).toBe("/repo/src");
    await shell.run("cd ..");
    expect(shell.cwd()).toBe("/repo");
  });
  it("leaves cwd alone when a && chain fails before the cd", async () => {
    const shell = createShell({ fs: workspace(), cwd: "/repo" });
    expect((await shell.run("cat nowhere && cd src")).exitCode).toBe(1);
    expect(shell.cwd()).toBe("/repo");
  });
  it("changes cwd only when a mixed list selects cd", async () => {
    const shell = createShell({ fs: workspace(), cwd: "/repo" });
    expect((await shell.run("true || cd src; pwd")).stdout).toBe("/repo\n");
    expect(shell.cwd()).toBe("/repo");
    expect((await shell.run("false && cd src || cd src; pwd")).stdout).toBe("/repo/src\n");
    expect(shell.cwd()).toBe("/repo/src");
  });
  it("persists cwd from before an exited run and skips later changes", async () => {
    const shell = createShell({ fs: workspace(), cwd: "/repo" });
    expect(await shell.run("cd src; exit 7; cd ..")).toMatchObject({
      exitCode: 7,
      cwd: "/repo/src",
    });
    expect(shell.cwd()).toBe("/repo/src");
    expect((await shell.run("pwd")).stdout).toBe("/repo/src\n");
  });
  it("still honours an explicit cd prefix", async () => {
    // Agents will keep writing it out of habit; it has to keep working.
    const shell = createShell({ fs: workspace(), cwd: "/" });
    expect((await shell.run("cd /repo/src && ls")).stdout).toBe("alpha.ts\n");
    expect(shell.cwd()).toBe("/repo/src");
  });
});

// Between two runs only the row and the tables of the filesystem are left.
describe("the directory itself persists, not its name", () => {
  async function entered(way = "/repo/src"): Promise<{ fs: Filesystem; revive: () => Shell }> {
    const fs = workspace();
    fs.writeFiles([{ path: "/repo/link", target: "src" }]);
    const revive = (): Shell => createShell({ fs, sessionId: "agent-1", cwd: "/repo" });
    expect((await revive().run(`cd ${way}`)).exitCode).toBe(0);
    return { fs, revive };
  }

  it("follows it when it is moved, or a directory above it", async () => {
    const { fs, revive } = await entered();
    fs.rename("/repo/src", "/repo/moved");
    expect((await revive().run("cat alpha.ts; cat ../README.md")).stdout).toBe("alpha\nreadme\n");
    fs.rename("/repo", "/top");
    expect((await revive().run("cat alpha.ts ../README.md; pwd")).stdout).toBe(
      "alpha\nreadme\n/repo/src\n",
    );
  });

  it("stays in it when the link it was entered through leads elsewhere", async () => {
    const { fs, revive } = await entered("/repo/link");
    fs.writeFiles([{ path: "/repo/other/alpha.ts", bytes: ENCODER.encode("other\n") }]);
    fs.removeFiles(["/repo/link"]);
    fs.symlink("other", "/repo/link");
    const shell = revive();
    expect((await shell.run("cat alpha.ts; pwd")).stdout).toBe("alpha\n/repo/link\n");
    expect((await shell.run("cd . && cat alpha.ts")).stdout).toBe("other\n");
  });

  it("is nowhere once it was removed, even if a new one gets its name", async () => {
    const { fs, revive } = await entered();
    fs.removeFiles(["/repo/src"], { recursive: true });
    fs.writeFiles([{ path: "/repo/src/alpha.ts", bytes: ENCODER.encode("new\n") }]);
    const shell = revive();
    expect(await shell.run("cat alpha.ts")).toMatchObject({ exitCode: 1, stdout: "" });
    expect((await shell.run("rm -rf alpha.ts *; echo x > made")).exitCode).toBe(1);
    expect(fs.readdir("/repo/src").map((entry) => entry.name)).toEqual(["alpha.ts"]);
    // It still knows the one above, and the way back in is a `cd` away.
    expect((await shell.run("cat ../README.md; cd /repo/src && cat alpha.ts")).stdout).toBe(
      "readme\nnew\n",
    );
  });

  it("does not leave a removed directory for one above that is gone too", async () => {
    const { fs, revive } = await entered();
    fs.removeFiles(["/repo"], { recursive: true });
    fs.writeFiles([{ path: "/repo/README.md", bytes: ENCODER.encode("new\n") }]);
    expect(await revive().run("cat ../README.md; rm ../README.md")).toMatchObject({ exitCode: 1 });
    expect(fs.exists("/repo/README.md")).toBe(true);
  });

  it("knows the directory it was moved into by a run that names it only absolutely", async () => {
    const { fs, revive } = await entered();
    fs.writeFiles([{ path: "/repo/sub/README.md", bytes: ENCODER.encode("sub\n") }]);
    await revive().run("mv /repo/src /repo/sub/src");
    await revive().run("rm -r /repo/sub/src");
    expect((await revive().run("cat ../README.md")).stdout).toBe("sub\n");
  });

  it.each(["cd .; ", ""])("holds for the first directory: %j", async (enter) => {
    const fs = workspace();
    const revive = (): Shell => createShell({ fs, sessionId: "agent-1", cwd: "/repo/src" });
    await revive().run(`${enter}mv ../src ../moved; mkdir ../src; echo new > ../src/alpha.ts`);
    expect((await revive().run("rm alpha.ts; pwd")).stdout).toBe("/repo/src\n");
    expect(fs.exists("/repo/moved/alpha.ts")).toBe(false);
    expect(fs.exists("/repo/src/alpha.ts")).toBe(true);
  });

  it("is nowhere once a run removed the first directory", async () => {
    const fs = workspace();
    const revive = (): Shell => createShell({ fs, sessionId: "agent-1", cwd: "/repo/src" });
    await revive().run("rm -r ../src; mkdir /repo/src; echo new > /repo/src/alpha.ts");
    expect((await revive().run("rm -f alpha.ts *; cat ../README.md")).stdout).toBe("readme\n");
    expect(fs.exists("/repo/src/alpha.ts")).toBe(true);
  });

  it("does not give its directory to a session that went elsewhere since", async () => {
    const fs = workspace();
    const revive = (): Shell => createShell({ fs, sessionId: "agent-1", cwd: "/repo" });
    initializeShellSchema(fs.db);
    const published = new PublishedSession(fs.db, "agent-1");
    published.setCwd("/repo/src");
    fs.writeFiles([{ path: "/repo/two/alpha.ts", bytes: ENCODER.encode("two\n") }]);
    const stale = revive();
    expect(stale.cwd()).toBe("/repo/src");
    published.setCwd("/repo/two");
    await stale.run("cat alpha.ts");
    expect((await revive().run("pwd; rm alpha.ts")).stdout).toBe("/repo/two\n");
    expect(["/repo/src", "/repo/two"].map((path) => fs.readdir(path).length)).toEqual([1, 0]);
  });

  it.each([
    "rm ../link; ln -s two ../link",
    "rm /repo/link; ln -s two /repo/link",
    "rm -f /repo/link && ln -s /repo/two /repo/link",
    "ln -sfn two /repo/link",
    "mv /repo/link /repo/gone; ln -s two /repo/link",
    "mkdir /repo/n; ln -s two /repo/n/link; mv /repo/n/link /repo",
    "mkdir /repo/n; ln -s two /repo/n/link; cp -r /repo/n/link /repo",
    "cat alpha.ts; cd .; rm ../link; ln -s two ../link",
    "relink",
  ])("stays in a first directory whose link is replaced: %s", async (script) => {
    const fs = workspace();
    fs.writeFiles([
      { path: "/repo/link", target: "src" },
      { path: "/repo/two/alpha.ts", bytes: ENCODER.encode("two\n") },
    ]);
    const relink = async () => {
      fs.removeFiles(["/repo/link"]);
      fs.symlink("two", "/repo/link");
      return result(empty());
    };
    const commands = new Map([["relink", relink]]);
    const revive = (): Shell =>
      createShell({ fs, sessionId: "agent-1", cwd: "/repo/link", commands });
    expect((await revive().run(script)).exitCode).toBe(0);
    expect(fs.readlink("/repo/link")).toMatch(/two$/);
    expect((await revive().run("rm alpha.ts; pwd")).stdout).toBe("/repo/link\n");
    expect(["/repo/src", "/repo/two"].map((path) => fs.readdir(path).length)).toEqual([0, 1]);
  });

  it("stays in a first directory whose link has the name of /dev/null", async () => {
    const fs = workspace();
    fs.writeFiles([
      { path: "/links/null", target: "../repo/src" },
      { path: "/repo/two/alpha.ts", bytes: ENCODER.encode("two\n") },
    ]);
    const revive = (): Shell => createShell({ fs, sessionId: "agent-1", cwd: "/links/null" });
    await revive().run("cp /dev/null /links; rm /links/null; ln -s ../repo/two /links/null");
    await revive().run("rm alpha.ts");
    expect(["/repo/src", "/repo/two"].map((path) => fs.readdir(path).length)).toEqual([0, 1]);
  });

  it.each([
    "mkdir -p sub/src; rm -r sub/src",
    "mkdir -p sub/repo; mv sub/repo sub/src",
    "mv ../src ../moved; mkdir ../src",
    "rm -r ../src",
  ])("does not take a session back that went elsewhere since: %s", async (script) => {
    const fs = workspace();
    fs.writeFiles([{ path: "/repo/two/alpha.ts", bytes: ENCODER.encode("two\n") }]);
    const revive = (): Shell => createShell({ fs, sessionId: "agent-1", cwd: "/repo/src" });
    const stale = revive();
    expect(stale.cwd()).toBe("/repo/src");
    await revive().run("cd ../two");
    await stale.run(script);
    expect((await revive().run("pwd; cat alpha.ts")).stdout).toBe("/repo/two\ntwo\n");
  });

  it("costs an injected command a lookup only while nobody knows the directory", async () => {
    const fs = workspace();
    let act = (): void => {};
    const mine = async () => {
      act();
      return result(empty());
    };
    const revive = (): Shell =>
      createShell({ fs, sessionId: "agent-1", cwd: "/repo", commands: new Map([["mine", mine]]) });
    // It may move the directory, and then the name would lead a later command elsewhere.
    expect((await revive().run("mine; mine")).operations).toBe(1);
    await revive().run("cd src");
    expect((await revive().run("mine; mine")).operations).toBe(0);
    act = () => {
      fs.rename("/repo/src", "/repo/moved");
      fs.writeFiles([{ path: "/repo/src/alpha.ts", bytes: ENCODER.encode("new\n") }]);
    };
    expect((await revive().run("mine; rm alpha.ts")).exitCode).toBe(0);
    expect(fs.exists("/repo/moved/alpha.ts")).toBe(false);
    expect(fs.exists("/repo/src/alpha.ts")).toBe(true);
  });

  it("costs a session nothing before its first `cd`", async () => {
    const fs = workspace();
    await createShell({ fs, sessionId: "agent-1", cwd: "/repo/src" }).run(
      "cat alpha.ts; mkdir sub; rm -r sub; mv alpha.ts beta.ts",
    );
    expect(fs.db.one("SELECT count(*) AS n FROM shell_directories")).toEqual({ n: 0 });
  });
});
