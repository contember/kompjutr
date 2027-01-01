// The two kompjutr compositions the differential tester plays: the Unix one over a
// host directory, and the Durable Object one, whose index tracker takes the sparse paths.

import type { LocalWorkspace } from "@kompjutr/local";
import type { SqlDatabase } from "@kompjutr/sqlite";
import { createGit, type Stat, Workspace } from "../../../packages/do/src/index.js";
import type { Git } from "../../../packages/git/src/client.js";
import { hasErrorCode } from "../../../packages/git/src/common/errors.js";
import { comparePaths } from "../../../packages/git/src/common/streams.js";
import type { Worktree } from "../../../packages/git/src/ops/worktree/worktree.js";
import { localFixture } from "../../local/helpers.js";
import { SqliteTestStorage } from "../storage.js";
import {
  type DiskEntry,
  movePath,
  parentPaths,
  readDisk,
  removePath,
  writeFile,
  writeSymlink,
} from "./disk.js";

export type EngineKind = "local" | "durable-object";

/** One kompjutr repository at `/` and the edits a user makes beside it. */
export interface Engine {
  /** Rows SQLite returned since the start; only the Durable Object composition counts. */
  rowsReturned(): number;
  readonly git: Git;
  readonly database: SqlDatabase;
  readonly worktree: Worktree;
  write(path: string, bytes: Buffer, executable: boolean): void;
  symlink(path: string, target: string): void;
  remove(path: string): void;
  /** A missing source, an occupied destination or one below a non-directory is a no-op. */
  move(from: string, to: string): void;
  read(): DiskEntry[];
  /**
   * Run a comparison read and put the index tracker back: status reseals it, so the op
   * after it would never meet the marks the op before it left. Blob ids it cached stay.
   */
  observe<T>(read: () => Promise<T>): Promise<T>;
  /** A new process or Durable Object instance over the same storage. */
  reopen(): void;
  dispose(): void;
}

/** Both sides commit at this instant, so equal commits get equal OIDs. */
export const FIXED_TIME = 1_577_836_800_000; // 2020-01-01T00:00:00Z

const OPTIONS = {
  now: () => FIXED_TIME,
  timezoneOffset: () => 0,
  defaultGitIdentity: { name: "Fixture", email: "fixture@example.com" },
};

export function createEngine(kind: EngineKind): Engine {
  return kind === "local" ? localEngine() : durableObjectEngine();
}

function localEngine(): Engine {
  const fixture = localFixture();
  const root = fixture.root;
  let workspace: LocalWorkspace;
  try {
    workspace = fixture.workspace(OPTIONS);
  } catch (error) {
    fixture.dispose();
    throw error;
  }
  return {
    rowsReturned() {
      throw new Error("the local composition does not count rows");
    },
    get git() {
      return workspace.git;
    },
    get database() {
      return workspace.database;
    },
    get worktree() {
      return workspace.drive;
    },
    write: (path, bytes, executable) => writeFile(root, path, bytes, executable),
    symlink: (path, target) => writeSymlink(root, path, target),
    remove: (path) => removePath(root, path),
    move: (from, to) => movePath(root, from, to),
    read: () => readDisk(root),
    observe: (read) => read(),
    reopen() {
      workspace.close();
      workspace = fixture.workspace(OPTIONS);
    },
    dispose() {
      try {
        workspace.close();
      } finally {
        fixture.dispose();
      }
    },
  };
}

function durableObjectEngine(): Engine {
  const storage = new SqliteTestStorage();
  const open = (): Workspace => new Workspace({ storage, git: createGit(), ...OPTIONS });
  let workspace = open();
  /** As `lstat` on disk sees it: nothing lies below a file or a looping symlink. */
  const stat = (path: string): Stat | null => {
    try {
      return workspace.filesystem.stat(`/${path}`);
    } catch (error) {
      if (hasErrorCode(error, "ENOTDIR") || hasErrorCode(error, "ELOOP")) return null;
      throw error;
    }
  };
  const remove = (path: string): void => {
    if (stat(path) === null) return;
    workspace.filesystem.removeFiles([`/${path}`], { recursive: true, force: true });
  };
  /** As on disk: a file or symlink above `path`, or anything at it, gives way. */
  const clearFor = (path: string): string => {
    for (let at = path.indexOf("/"); at !== -1; at = path.indexOf("/", at + 1)) {
      const parent = path.slice(0, at);
      const above = stat(parent);
      if (above !== null && above.type !== "dir") remove(parent);
    }
    remove(path);
    const parent = path.slice(0, Math.max(0, path.lastIndexOf("/")));
    if (parent !== "") workspace.filesystem.makeDirectories([`/${parent}`]);
    return `/${path}`;
  };
  return {
    rowsReturned: () => storage.rowCount,
    get git() {
      return workspace.git;
    },
    get database() {
      return workspace.db;
    },
    get worktree() {
      return workspace.filesystem;
    },
    write(path, bytes, executable) {
      const files = workspace.filesystem;
      const mode = executable ? 0o755 : 0o644;
      // An editor overwrites a file in place, which marks it through other triggers.
      if (stat(path)?.type === "file") {
        files.writeFile(`/${path}`, new Uint8Array(bytes));
        files.chmod(`/${path}`, mode);
        return;
      }
      files.writeFile(clearFor(path), new Uint8Array(bytes), { mode });
    },
    symlink(path, target) {
      workspace.filesystem.symlink(target, clearFor(path));
    },
    remove,
    move(from, to) {
      const files = workspace.filesystem;
      if (stat(from) === null || stat(to) !== null) return;
      if (parentPaths(to).some((path) => (stat(path)?.type ?? "dir") !== "dir")) return;
      const parent = to.slice(0, Math.max(0, to.lastIndexOf("/")));
      if (parent !== "") files.makeDirectories([`/${parent}`]);
      files.rename(`/${from}`, `/${to}`);
    },
    read: () => readDurableObject(workspace),
    async observe(read) {
      const tables = ["git_index_state", "git_index_dirty"];
      for (const table of tables) {
        storage.db.exec(`CREATE TEMP TABLE observed_${table} AS SELECT * FROM main.${table}`);
      }
      try {
        return await read();
      } finally {
        for (const table of tables) {
          storage.db.exec(`DELETE FROM main.${table};
            INSERT INTO main.${table} SELECT * FROM observed_${table};
            DROP TABLE observed_${table}`);
        }
      }
    },
    reopen() {
      workspace = open();
    },
    dispose: () => storage.db.close(),
  };
}

function readDurableObject({ filesystem }: Workspace): DiskEntry[] {
  const entries: DiskEntry[] = [];
  for (const entry of filesystem.scanStream(filesystem.realpath("/"))) {
    const path = entry.path.slice(1);
    if (path === "") continue;
    if (entry.type === "dir") entries.push({ path, type: "dir" });
    else if (entry.type === "symlink") {
      entries.push({ path, type: "symlink", target: filesystem.readlink(entry.path) });
    } else {
      entries.push({
        path,
        type: "file",
        executable: (entry.mode & 0o111) !== 0,
        content: Buffer.from(filesystem.readFile(entry.path)).toString("hex"),
      });
    }
  }
  return entries.sort((left, right) => comparePaths(left.path, right.path));
}
