import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { runMaintenanceScenario } from "./helpers/maintenance-scenario.js";
import { startWorkerdServer } from "./helpers/server-workerd.js";
import { SqliteTestStorage } from "./helpers/storage.js";

const MERGE = ["commit main", "commit main", "commit topic", "blob new", "blob new"];
const REBASE = [
  // The operation: original head, current parent, upstream, base.
  "commit topic",
  "commit new",
  "commit main",
  "commit base",
  // The applied step: source, its parent, result. Then the conflicted one.
  "commit clean",
  "commit base",
  "commit new",
  "commit topic",
  "commit clean",
  // The conflicted path: index, worktree.
  "blob new",
  "blob new",
];
const EXPECTED = {
  status: "complete",
  reachableObjects: 14,
  merge: { whole: MERGE, paged: MERGE },
  rebase: { whole: REBASE, paged: REBASE },
  keptHistory: ["new", "forgotten", "forgotten root"],
};

it("collects a repository with pending operations to the end under Node", async () => {
  expect(await runMaintenanceScenario(new SqliteTestStorage())).toEqual(EXPECTED);
});

// workerd caps a compound SELECT at 5 terms; node:sqlite keeps SQLite's 500.
it("collects a repository with pending operations to the end under workerd", async () => {
  const directory = await mkdtemp(join(tmpdir(), "kompjutr-maintenance-workerd-"));
  try {
    const server = await startWorkerdServer(directory, {
      entry: "tests/helpers/maintenance-worker.ts",
      exportName: "MaintenanceProbe",
    });
    try {
      const response = await fetch(server.url);
      const outcome: unknown = await response.json();
      expect(outcome).toEqual(EXPECTED);
    } finally {
      await server.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
