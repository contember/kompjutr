// One maintenance scenario for both storages: plain Node and a real workerd
// Durable Object, which refuses statements that node:sqlite accepts.

import type { DurableObjectStorageLike } from "../../packages/do/src/db/db.js";
import { Database } from "../../packages/do/src/db/db.js";
import { Workspace } from "../../packages/do/src/runtime/workspace.js";
import { createGit } from "../../packages/git/src/client.js";
import { utf8 } from "../../packages/git/src/common/bytes.js";
import { SqliteGitDatabase } from "../../packages/git/src/store/index.js";
import { GC_GRACE_MS } from "../../packages/git/src/store/maintenance/sweep.js";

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
  /** Subjects reachable from a new commit whose parent was old and unreachable. */
  readonly keptHistory: string[];
}

/**
 * Leaves a conflicted merge and a conflicted rebase, collects to the end, then collects again
 * between naming an old unreachable history in a new commit and pointing a ref at it.
 */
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

  // The other two checkouts have an operation pending, which refuses these commands.
  const dir = "/idle";
  await workspace.git.worktreeAdd({
    dir: "/work",
    root: dir,
    target: { kind: "new-branch", name: "idle", startPoint: "main" },
  });
  const collect = async () => {
    for (let calls = 0; calls < MAX_CALLS; calls++) {
      const result = await workspace.git.maintenance({ dir });
      if (result.status === "complete") return result;
    }
    throw new Error("maintenance did not finish");
  };
  const tree = "main^{tree}";
  const root = await workspace.git.commitTree({ dir, tree, message: "forgotten root" });
  const tip = await workspace.git.commitTree({ dir, tree, message: "forgotten", parent: [root] });
  const { status, reachableObjects } = await collect();
  now += GC_GRACE_MS + 1;
  const named = await workspace.git.commitTree({ dir, tree, message: "new", parent: [tip] });
  await collect();
  await workspace.git.updateRef({ dir, ref: "refs/checkpoints/one", value: named });
  await collect();
  const keptHistory = (await workspace.git.log({ dir, ref: named })).map(({ message }) =>
    message.trim(),
  );
  return { status, reachableObjects, merge, rebase, keptHistory };
}
