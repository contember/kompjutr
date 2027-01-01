// Git puts a new file in place of a tracked one, so a hard link to the old file
// keeps the old content. One script runs in Bash with the real `git` and in the
// shell with ours; the content of every name and the status must be the same.

import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { createGitCommand } from "../../packages/do/src/git-shell.js";
import { Workspace } from "../../packages/do/src/runtime/workspace.js";
import { empty } from "../../packages/do/src/shell/exec/bytes.js";
import { type Command, result } from "../../packages/do/src/shell/exec/context.js";
import { createShell } from "../../packages/do/src/shell/index.js";
import { createGit } from "../../packages/git/src/client.js";
import { GitFixture } from "../helpers/git.js";
import { SqliteTestStorage } from "../helpers/storage.js";

const SHOW =
  "for f in a b c untracked dir/link; do if [ -e $f ]; then echo $f; wc -c < $f; tail -c 20 $f; fi; done";
const CLEAN = `git status --porcelain; ${SHOW}`;

/** `main` has a, b and c; `other` changes them all. */
const SETUP = [
  "echo a1 > a; echo b1 > b; echo c1 > c; echo '/untracked' > .gitignore; echo '/dir/' >> .gitignore",
  "git add .; git commit -m one; git branch other; git checkout other",
  "echo a2 > a; echo b2 > b; echo c2 > c; git commit -a -m two; git checkout main",
].join("\n");

async function runOurs(script: string): Promise<string> {
  const workspace = new Workspace({
    storage: new SqliteTestStorage(),
    git: createGit(),
    defaultGitIdentity: { name: "Fixture", email: "fixture@example.com" },
    now: () => 1_577_836_800_000,
  });
  const dir = "/repo";
  workspace.filesystem.mkdir(dir);
  await workspace.git.init({ dir });
  const cli = createGitCommand(workspace.git);
  // The client can do these two; its command line cannot start them.
  const git: Command = async (context) => {
    const [name, commit = ""] = context.argv;
    if (name === "merge" && !commit.startsWith("--")) {
      const merged = await workspace.git.merge({ dir, theirs: commit });
      return result(empty(), merged.conflicted === true ? 1 : 0);
    }
    if (name === "cherry-pick") await workspace.git.cherryPick({ dir, source: commit });
    else return cli(context);
    return result(empty());
  };
  const commands = new Map([["git", git]]);
  const shell = createShell({ fs: workspace.filesystem, cwd: dir, commands });
  const run = await shell.run(`set -e\n${script}`);
  expect(run.exitCode, run.stderr).toBe(0);
  return (await shell.run(CLEAN)).stdout;
}

function runReal(script: string): string {
  const fixture = new GitFixture().init();
  try {
    fixture.git("config", "user.name", "Fixture");
    fixture.git("config", "user.email", "fixture@example.com");
    const run = spawnSync(
      "bash",
      ["--noprofile", "--norc", "-c", `set -e\n{ ${script}\n} > /dev/null 2>&1\nset +e\n${CLEAN}`],
      {
        cwd: fixture.dir,
        env: {
          PATH: process.env.PATH,
          LC_ALL: "C",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_SYSTEM: "/dev/null",
          GIT_EDITOR: "true",
        },
        encoding: "utf8",
      },
    );
    expect(run.status, run.stderr).toBe(0);
    return run.stdout;
  } finally {
    fixture.dispose();
  }
}

describe("a hard link beside a file Git writes", () => {
  it.each([
    ["checkout, an untracked link", "ln a untracked; git checkout other"],
    ["checkout, a link in another directory", "mkdir dir; ln a dir/link; git checkout other"],
    ["checkout, two tracked names", "ln -f a b; git commit -a -m l; git checkout other"],
    [
      "checkout, three tracked names and an untracked one",
      "ln -f a b; ln -f a c; ln a untracked; git commit -a -m l; git checkout other",
    ],
    ["checkout of a path", "ln a untracked; echo edit >> a; git checkout HEAD -- a"],
    ["checkout of a path from a commit", "ln a untracked; git checkout other -- a"],
    ["restore", "ln a untracked; echo edit >> a; git restore a"],
    ["reset --hard after an edit", "ln a untracked; echo edit >> a; git reset --hard"],
    ["reset --hard to a commit", "ln a untracked; git reset --hard other"],
    ["fast-forward merge", "ln a untracked; git merge other"],
    ["three-way merge", "echo d > d; git add d; git commit -m d; ln a untracked; git merge other"],
    [
      "a merge with a conflict, aborted",
      "echo a3 > a; git commit -a -m a3; ln a untracked; git merge other || git merge --abort",
    ],
    [
      "a merge with a conflict",
      "echo a3 > a; git commit -a -m a3; ln a untracked; ln b dir-b; git merge other || cat dir-b > c; rm dir-b",
    ],
    [
      "cherry-pick",
      "echo d > d; git add d; git commit -m d; ln a untracked; git cherry-pick other",
    ],
    ["rebase", "echo d > d; git add d; git commit -m d; ln a untracked; git rebase other"],
    [
      "a file that becomes a symlink",
      "git checkout -b sym; rm a; ln -s b a; git add a; git commit -m sym; git checkout main; ln a untracked; git checkout sym",
    ],
    [
      "a file that becomes executable",
      "git checkout -b x; chmod +x a; git commit -a -m x; git checkout main; ln a untracked; git checkout x; [ ! -x untracked ]",
    ],
    [
      "files of several chunks",
      "git checkout -b big; seq 1 200000 > a; echo small > b; git commit -a -m big; git checkout main; seq 1 150000 > a; ln -f a b; git commit -a -m big; ln a untracked; git checkout big",
    ],
  ])("%s", async (_name, script) => {
    const source = `${SETUP}\n${script}`;
    expect(await runOurs(source)).toBe(runReal(source));
  });
});
