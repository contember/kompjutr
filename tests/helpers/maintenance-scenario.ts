// One maintenance scenario for both storages: plain Node and a real workerd
// Durable Object, which refuses statements that node:sqlite accepts.

import type { DurableObjectStorageLike } from "../../packages/do/src/db/db.js";
import { Database } from "../../packages/do/src/db/db.js";
import { Workspace } from "../../packages/do/src/runtime/workspace.js";
import { createGit } from "../../packages/git/src/client.js";
import { utf8 } from "../../packages/git/src/common/bytes.js";
import { SqliteGitDatabase } from "../../packages/git/src/store/index.js";

const MAX_CALLS = 200;

interface PendingRoots {
  readonly whole: string[];
  readonly paged: string[];
}

export interface MaintenanceOutcome {
  readonly status: string;
  readonly reachableObjects: number;
  readonly merge: PendingRoots;
  readonly rebase: PendingRoots;
}

/** Leaves a conflicted merge and a conflicted rebase, then collects to the end. */
export async function runMaintenanceScenario(
  storage: DurableObjectStorageLike,
): Promise<MaintenanceOutcome> {
  let now = 1_800_000_000_000;
  const workspace = new Workspace({
    storage,
    git: createGit(),
    now: () => now,
    defaultGitIdentity: { name: "Maintenance", email: "maintenance@example.com" },
  });
  const git = async (cwd: string, line: string, exitCode = 0): Promise<string> => {
    const run = await workspace.git.runCli({ argv: line.split(" "), cwd });
    if (run.exitCode !== exitCode) throw new Error(`git ${line}: ${run.exitCode} ${run.stderr}`);
    return run.stdout;
  };
  const labels = new Map<string, string>();
  const commit = async (path: string, text: string, label: string): Promise<void> => {
    now += 1_000;
    workspace.filesystem.writeFile(`/work/${path}`, utf8.encode(text));
    await git("/work", `add ${path}`);
    await git("/work", `commit -m ${label}`);
    labels.set((await git("/work", "rev-parse HEAD")).trim(), label);
  };

  workspace.filesystem.mkdir("/work");
  await git("/work", "init --initial-branch=main");
  await commit("file", "base\n", "base");
  await git("/work", "switch -c topic");
  await commit("clean", "clean\n", "clean");
  await commit("file", "topic\n", "topic");
  await git("/work", "switch main");
  await commit("file", "main\n", "main");
  await workspace.git.worktreeAdd({
    dir: "/work",
    root: "/linked",
    target: { kind: "new-branch", name: "rebasing", startPoint: "topic" },
  });
  await git("/work", "switch -c merging");
  await workspace.git.merge({ dir: "/work", theirs: "topic" });
  await git("/linked", "rebase main", 1);

  const database = new SqliteGitDatabase(new Database(storage));
  const pendingRoots = (root: string): PendingRoots => {
    const row = database.findCheckout(root);
    if (row === null) throw new Error(`no checkout at ${root}`);
    const checkout = database.openCheckout(row);
    const read = (limit: number): string[] => {
      const roots: string[] = [];
      for (let cursor: number | null = 0; cursor !== null; ) {
        const page = checkout.operationRootPage(cursor, limit);
        for (const { type, oid } of page.roots) roots.push(`${type} ${labels.get(oid) ?? "new"}`);
        cursor = page.nextCursor;
      }
      return roots;
    };
    return { whole: read(256), paged: read(1) };
  };
  const merge = pendingRoots("/work");
  const rebase = pendingRoots("/linked");

  for (let calls = 0; calls < MAX_CALLS; calls++) {
    const result = await workspace.git.maintenance({ dir: "/work" });
    if (result.status === "progress") continue;
    return { status: result.status, reachableObjects: result.reachableObjects, merge, rebase };
  }
  throw new Error("maintenance did not finish");
}
