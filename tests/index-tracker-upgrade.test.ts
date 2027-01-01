import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { createFilesystem } from "../packages/do/src/fs/filesystem.js";
import { Workspace } from "../packages/do/src/runtime/workspace.js";
import { createGit } from "../packages/git/src/client.js";
import { utf8 } from "../packages/git/src/common/bytes.js";
import {
  iterateIndexTrackerDirty,
  readIndexTrackerState,
} from "../packages/git/src/do-fs/indexes/index-tracker.js";
import { TestDatabase } from "./helpers/db.js";
import { SqliteTestStorage } from "./helpers/storage.js";

// Releases up to 0.1.13 install the same tracker triggers as 0.1.4.
const FIXTURE = readFileSync(new URL("./fixtures/workspace-0.1.4.sql", import.meta.url), "utf8");
const WORK = 2;

function releasedStore(): SqliteTestStorage {
  const storage = new SqliteTestStorage();
  storage.db.exec(`BEGIN; ${FIXTURE} COMMIT;`);
  return storage;
}

function open(storage: SqliteTestStorage): Workspace {
  return new Workspace({
    storage,
    git: createGit(),
    defaultGitIdentity: { name: "Agent", email: "agent@example.com" },
    now: () => 1_577_836_900_000,
  });
}

async function git(workspace: Workspace, line: string): Promise<string> {
  const run = await workspace.git.runCli({ argv: line.split(" "), cwd: "/work" });
  expect(run).toMatchObject({ exitCode: 0, stderr: "" });
  return run.stdout;
}

it("keeps status exact when it replaces the triggers of a released version", async () => {
  const tree = (await git(open(releasedStore()), "rev-parse HEAD^{tree}")).trim();

  const storage = releasedStore();
  const db = new TestDatabase(storage);
  db.run(
    "UPDATE git_index_state SET complete = 1, baseline_tree_oid = ? WHERE checkout_id = ?",
    tree,
    WORK,
  );
  const files = createFilesystem(db, { now: () => 1_577_836_850_000 });
  files.writeFile("/work/a.txt", utf8.encode("changed\n"));
  files.writeFile("/work/new.txt", utf8.encode("new\n"));
  const marks = [
    { path: "a.txt", flags: 2 },
    { path: "new.txt", flags: 2 },
  ];
  expect([...iterateIndexTrackerDirty(db, WORK)]).toEqual(marks);

  const changed = " M a.txt\n?? new.txt\n";
  const upgraded = open(storage);
  void upgraded.git;
  expect(readIndexTrackerState(db, WORK)).toEqual({ available: false });
  expect(await git(upgraded, "status --porcelain")).toBe(changed);
  expect(readIndexTrackerState(db, WORK)).toEqual({ available: true, baselineTreeOid: tree });
  expect([...iterateIndexTrackerDirty(db, WORK)]).toEqual(marks);

  // The upgrade happens once: a reopened workspace keeps the tracker complete.
  const reopened = open(storage);
  void reopened.git;
  expect(readIndexTrackerState(db, WORK)).toEqual({ available: true, baselineTreeOid: tree });
  expect(await git(reopened, "status --porcelain")).toBe(changed);

  reopened.filesystem.writeFile("/work/a.txt", utf8.encode("changed again\n"));
  reopened.filesystem.rm("/work/new.txt");
  expect(await git(reopened, "status --porcelain")).toBe(" M a.txt\n");
  await git(reopened, "checkout HEAD -- a.txt");
  expect(await git(reopened, "status --porcelain")).toBe("");
});
