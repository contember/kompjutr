// `..` after a link must not become a way out: neither above `/`, nor out of a
// mounted view. The oracle inside a view is a path that reaches the same place
// without a link, and the state of everything the view does not show.

import { beforeEach, describe, expect, it } from "vitest";
import { createFilesystem } from "../../packages/do/src/fs/filesystem.js";
import { createMountedFilesystem } from "../../packages/do/src/fs/mounted/view.js";
import type { Filesystem } from "../../packages/do/src/fs/types.js";
import { createGitCommand } from "../../packages/do/src/git-shell.js";
import { Workspace } from "../../packages/do/src/runtime/workspace.js";
import { createShell, type Shell } from "../../packages/do/src/shell/index.js";
import { createGit } from "../../packages/git/src/client.js";
import { TestDatabase } from "../helpers/db.js";
import { outsideState, sessions } from "../helpers/mounted.js";
import { SqliteTestStorage } from "../helpers/storage.js";

const W = "/home/user/workspace";
const ENCODER = new TextEncoder();

describe("`..` at the root", () => {
  it("stays there, whatever links lead to it", async () => {
    const fs = createFilesystem(new TestDatabase());
    fs.writeFiles([
      { path: "/f", bytes: ENCODER.encode("root\n") },
      { path: "/repo/d/s/x", bytes: ENCODER.encode("ex\n") },
      { path: "/repo/up", target: "../../../.." },
      { path: "/repo/abs", target: "/../../repo/d/s" },
      { path: "/repo/top", target: "/" },
    ]);
    const shell = createShell({ fs, cwd: "/repo" });
    for (const path of [
      "up/../f",
      "up/../../f",
      "top/../../f",
      "abs/../../../../../f",
      "../../../f",
      "/repo/up/../../f",
    ]) {
      expect((await shell.run(`cat ${path}`)).stdout, path).toBe("root\n");
    }
    expect((await shell.run("cd up/../.. && pwd")).stdout).toBe("/\n");
    expect((await shell.run("echo new > /repo/up/../../new; ls /")).stdout).toBe("f\nnew\nrepo\n");
  });
});

describe("a shell started in a directory that was never made", () => {
  const started = (): Shell => {
    const fs = createFilesystem(new TestDatabase());
    fs.writeFiles([{ path: "/etc/f", bytes: ENCODER.encode("one\n") }]);
    return createShell({ fs, cwd: "/work" });
  };

  it("reads and writes above it", async () => {
    const run = await started().run(
      "cat ../etc/f; cat ../etc/../etc/f; echo ../etc/*; echo hi > ../new; cp ../etc/f ../etc/g; " +
        "mkdir -p ../x/y; mv ../new ../x/../etc; rm ../etc/f; find ../etc | sort; ls ..",
    );
    expect(run).toMatchObject({ exitCode: 0, stderr: "" });
    expect(run.stdout).toBe("one\none\n../etc/f\n../etc\n../etc/g\n../etc/new\netc\nx\n");
  });

  it("is refused a `..` below a real one that is gone with the one above it", async () => {
    const shell = started();
    await shell.run("mkdir -p /work/in; cd in");
    await shell.run("rm -r /work");
    expect(await shell.run("cat ../../etc/f")).toMatchObject({ exitCode: 1, stdout: "" });
    expect(await shell.run("rm -r ../../etc; cat /etc/f")).toMatchObject({ stdout: "one\n" });
  });

  it("is refused a `..` behind a name that is not there", async () => {
    expect(await started().run("cat nope/../../etc/f")).toMatchObject({ exitCode: 1, stdout: "" });
  });
});

describe("a mounted view", () => {
  let base: Filesystem;
  let view: Filesystem;
  let shell: Shell;
  beforeEach(() => {
    ({ base, view } = sessions());
    base.writeFiles([
      { path: "/w/a/in", target: "src" },
      { path: "/w/a/dir-s", target: "/s/b" },
      { path: "/w/a/climb", target: "../.." },
      { path: "/w/a/self", target: "." },
      { path: "/w/a/virtual", target: `${W}/src` },
    ]);
    shell = createShell({ fs: view, cwd: W });
  });

  /** Links out of the mount: into session B, above every mount, and by the view's own names. */
  const OUT = ["dir-b", "dir-s", "climb", "virtual"];

  it("reads nothing through a link that leaves it", async () => {
    for (const link of OUT) {
      for (const path of [
        `${link}/../README.md`,
        `${link}/../secret.txt`,
        `${link}/../b/secret.txt`,
        `${link}/../../top.txt`,
        `${link}/../top.txt`,
        `${W}/${link}/../README.md`,
      ]) {
        for (const command of ["cat", "head -1", "wc -c", "grep -h .", "ls", "cat <"]) {
          const run = await shell.run(`${command} ${path}`);
          expect(run.exitCode, `${command} ${path}`).not.toBe(0);
          expect(run.stdout, `${command} ${path}`).toBe("");
        }
      }
      expect((await shell.run(`echo ${link}/../*`)).stdout).toBe(`${link}/../*\n`);
      expect((await shell.run(`[ -e ${link}/.. ]`)).exitCode).toBe(1);
      expect((await shell.run(`cd ${link}/..`)).cwd).toBe(W);
    }
  });

  it("changes nothing through a link that leaves it", async () => {
    const outside = outsideState(base);
    const inside = (await shell.run("ls -lR .")).stdout;
    for (const link of OUT) {
      for (const command of [
        `echo x > ${link}/../new`,
        `echo x >> ${link}/../README.md`,
        `rm ${link}/../README.md`,
        `rm -rf ${link}/../src ${link}/../b`,
        `rm -rf ${link}/..`,
        `mv README.md ${link}/../new`,
        `mv ${link}/../README.md new`,
        `cp README.md ${link}/../new`,
        `cp ${link}/../secret.txt new`,
        `mkdir ${link}/../made`,
        `touch ${link}/../new`,
        `sed -i s/a/b/ ${link}/../README.md`,
        `rmdir ${link}/../src`,
      ]) {
        const run = await shell.run(command);
        // The operand is echoed as typed; the real path behind it is not.
        expect(run.stderr, command).not.toContain("/w/");
        expect((await shell.run("ls -lR .")).stdout, command).toBe(inside);
      }
    }
    expect(outsideState(base)).toEqual(outside);
  });

  it("names a refused path as the view shows it", async () => {
    base.writeFiles([
      { path: "/w/a/loop", target: "loop" },
      { path: "/w/it's/loop", target: "loop" },
      { path: "/w/it's/file", bytes: ENCODER.encode("x") },
    ]);
    for (const path of ["README.md/../x", "loop/../x"]) {
      expect(() => view.stat(`${W}/${path}`)).toThrow(`'${W}/`);
      for (const command of ["ls", "stat", "cat", "cp -r", "mv", "find", "rm", "wc"]) {
        const run = await shell.run(`${command} ${path} new`);
        expect(run.stderr, command).not.toContain("/w/");
      }
    }
    const quoted = createMountedFilesystem(base, [
      { path: "/repo", source: "/w/it's", mode: "rw" },
    ]);
    for (const path of ["/repo/file/../x", "/repo/loop/../x"]) {
      expect(() => quoted.stat(path)).toThrow(`'${path}'`);
    }
    expect(await shell.run("ls README.md/../x src/main.ts")).toMatchObject({
      exitCode: 2,
      stdout: "src/main.ts\n",
      stderr: "ls: cannot access 'README.md/../x': No such file or directory\n",
    });
  });

  it("follows a link that stays inside, and climbs only to what the view shows", async () => {
    expect((await shell.run("cat in/../README.md")).stdout).toBe("# A\n");
    expect((await shell.run("cd in && cat ../README.md && cd /home")).stdout).toBe("# A\n");
    await shell.run(`cd ${W}`);
    // The parent of a mount is the view's directory, not the source's.
    expect((await shell.run("cat self/../session/notes.txt")).stdout).toBe("session A notes\n");
    expect((await shell.run("cat in/../../session/notes.txt")).stdout).toBe("session A notes\n");
    expect((await shell.run("ls in/../..")).stdout).toBe("session\nworkspace\n");
    for (const path of ["in/../../../../../top.txt", "in/../../b/src/main.ts", "self/../../s/b"]) {
      const run = await shell.run(`cat ${path}`);
      expect(run.exitCode, path).toBe(1);
      expect(run.stdout).toBe("");
      expect(run.stderr).toMatch(/No such file or directory/);
    }
    expect((await shell.run("echo new > in/../made; cat made")).stdout).toBe("new\n");
  });

  it("answers the same for a root mount", async () => {
    const rooted = createMountedFilesystem(base, [{ path: "/", source: "/w/a", mode: "rw" }]);
    const top = createShell({ fs: rooted, sessionId: "rooted" });
    expect((await top.run("cat in/../../../README.md")).stdout).toBe("# A\n");
    for (const path of ["dir-b/../secret.txt", "climb/../top.txt", "climb/s/b/secret.txt"]) {
      const run = await top.run(`cat ${path}`);
      expect(run.exitCode, path).toBe(1);
      expect(run.stdout, path).toBe("");
    }
  });

  it("does not resolve a refused path as text", () => {
    for (const link of OUT) {
      expect(() => view.realpath(`${W}/${link}/x`), link).toThrow(/ENOENT/);
      expect(() => view.realpath(`${W}/${link}/..`), link).toThrow(/ENOENT/);
      expect(() => view.realpath(`${W}/${link}/../README.md`), link).toThrow(/ENOENT/);
    }
  });
});

describe("git below a linked working directory", () => {
  const repository = (): { readonly fs: Filesystem; readonly shell: Shell } => {
    const workspace = new Workspace({
      storage: new SqliteTestStorage(),
      git: createGit(),
      defaultGitIdentity: { name: "Agent", email: "agent@example.com" },
    });
    const fs = workspace.filesystem;
    fs.writeFiles([
      { path: "/repo/f", bytes: ENCODER.encode("one\n") },
      { path: "/repo/d/f", bytes: ENCODER.encode("two\n") },
      { path: "/repo/d/s/x", bytes: ENCODER.encode("ex\n") },
      { path: "/repo/sub", target: "d/s" },
    ]);
    const commands = new Map([["git", createGitCommand(workspace.git)]]);
    return { fs, shell: createShell({ fs, cwd: "/repo", commands }) };
  };

  it("is started in the physical one, as a process is", async () => {
    const { shell } = repository();
    const run = await shell.run("git init > log; cd sub; git add ../f; cd /repo; git ls-files");
    expect(run.stderr).toBe("");
    expect(run.stdout).toBe("d/f\n");
  });

  it("prints paths that lead back to the same files", async () => {
    const { shell } = repository();
    const run = await shell.run(
      [
        "git init > /log; git add .; git commit -m first >> /log",
        "echo one more > f; echo two more > d/f; cd sub",
        "git status --short",
        "git status --short | tail -n 1 | cut -c4- | xargs git restore --",
        "cat ../../f ../f",
      ].join("\n"),
    );
    expect(run.stderr).toBe("");
    expect(run.stdout).toBe(" M ../f\n M ../../f\none\ntwo more\n");
  });

  it("does not start when the working directory is gone", async () => {
    const { shell } = repository();
    await shell.run("git init > /log; mkdir gone; cd gone; rm -r ../gone");
    expect(await shell.run("git rev-parse --show-toplevel")).toMatchObject({
      exitCode: 128,
      stdout: "",
      stderr: "fatal: Unable to read current working directory: No such file or directory\n",
    });
  });
});
