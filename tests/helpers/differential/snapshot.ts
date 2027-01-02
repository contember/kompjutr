// The compared repository state, read the same way from both sides wherever
// the two can be asked the same question.

import { existsSync } from "node:fs";
import { join } from "node:path";

import { comparePaths } from "../../../packages/git/src/common/streams.js";
import type { GitContext } from "../../../packages/git/src/ops/core/context.js";
import { openRepository } from "../../../packages/git/src/ops/core/context.js";
import { SqliteGitDatabase } from "../../../packages/git/src/store/index.js";
import type { GitFixture } from "../git.js";
import { type DiskEntry, readDisk } from "./disk.js";
import { type Engine, FIXED_TIME } from "./engine.js";

export type Operation = "merge" | "cherry-pick" | "revert" | "rebase" | null;

export function gitOperation(fixture: GitFixture): Operation {
  const at = (path: string): boolean => existsSync(join(fixture.dir, ".git", path));
  if (at("rebase-merge") || at("rebase-apply")) return "rebase";
  if (at("CHERRY_PICK_HEAD")) return "cherry-pick";
  if (at("REVERT_HEAD")) return "revert";
  if (at("MERGE_HEAD")) return "merge";
  return null;
}

export interface Snapshot {
  head: string | null;
  branch: string | null;
  /** `<name> <oid>`, symbolic refs and `refs/remotes/<r>/HEAD` dropped. */
  refs: string[];
  /** `<mode> <oid> <stage>\t<path>`, as `git ls-files -s` prints it. */
  index: string[];
  /** `git status --porcelain=v2`. */
  status: string;
  worktree: DiskEntry[];
  operation: Operation;
  /** `<branch> <remote> <merge>` per local branch, `-` for an unset key. */
  upstreams: string[];
  originRefs: string[];
}

/** Written by `git clone`; kompjutr never records a remote's default branch. */
const REMOTE_HEAD = /^refs\/remotes\/[^/]+\/HEAD /;

function sortedRefs(refs: string[]): string[] {
  return refs.filter((ref) => !REMOTE_HEAD.test(ref)).sort(comparePaths);
}

/**
 * A fresh database handle per snapshot, so a reader never answers from a
 * cache the operation under test populated.
 */
function probe(engine: Engine): GitContext {
  return {
    database: new SqliteGitDatabase(engine.database),
    worktree: engine.worktree,
    now: () => FIXED_TIME,
    timezoneOffset: () => 0,
  };
}

export function kompjutrOperation(engine: Engine): Operation {
  return openRepository(probe(engine), "/").checkout.readOperationState()?.kind ?? null;
}

/** `unmade` names directories git makes and kompjutr does not; one that is empty is left out. */
export async function snapshotKompjutr(
  engine: Engine,
  origin: GitFixture | null,
  unmade: readonly string[] = [],
): Promise<Snapshot> {
  const repo = openRepository(probe(engine), "/");
  let head: string | null = null;
  try {
    head = repo.head().oid;
  } catch {
    head = null;
  }
  const status = await engine.observe(() =>
    engine.git.runCli({ argv: ["status", "--porcelain=v2"], cwd: "/" }),
  );
  const refs = sortedRefs(
    repo.store
      .listRefs("refs/")
      .filter((row) => !row.target.startsWith("ref: "))
      .map((row) => `${row.name} ${row.target}`),
  );
  return {
    head,
    branch: (await engine.git.currentBranch({ fullname: true })) ?? null,
    refs,
    index: [...repo.checkout.indexScan()].map(
      (entry) => `${entry.mode.toString(8)} ${entry.oid} ${entry.stage}\t${entry.path}`,
    ),
    status:
      status.exitCode === 0
        ? status.stdout.trimEnd()
        : `exit ${status.exitCode}: ${status.stderr.trimEnd()}`,
    worktree: withoutEmpty(engine.read(), unmade),
    operation: repo.checkout.readOperationState()?.kind ?? null,
    upstreams: await kompjutrUpstreams(engine, refs),
    originRefs: origin === null ? [] : gitRefs(origin),
  };
}

async function kompjutrUpstreams(engine: Engine, refs: string[]): Promise<string[]> {
  const read = async (path: string): Promise<string> => {
    const value = await engine.git.configGet({ path });
    return typeof value === "string" ? value : "-";
  };
  const out: string[] = [];
  for (const name of localBranches(refs)) {
    out.push(
      `${name} ${await read(`branch.${name}.remote`)} ${await read(`branch.${name}.merge`)}`,
    );
  }
  return out;
}

function gitUpstreams(fixture: GitFixture, refs: string[]): string[] {
  const read = (path: string): string => {
    const result = fixture.gitResult("config", "--get", path);
    return result.status === 0 ? result.stdout.trim() : "-";
  };
  return localBranches(refs).map(
    (name) => `${name} ${read(`branch.${name}.remote`)} ${read(`branch.${name}.merge`)}`,
  );
}

function localBranches(refs: string[]): string[] {
  return refs
    .map((ref) => ref.slice(0, ref.indexOf(" ")))
    .filter((name) => name.startsWith("refs/heads/"))
    .map((name) => name.slice("refs/heads/".length));
}

export function snapshotGit(
  fixture: GitFixture,
  origin: GitFixture | null,
  unmade: readonly string[] = [],
): Snapshot {
  const head = fixture.gitResult("rev-parse", "--verify", "--quiet", "HEAD");
  const branch = fixture.gitResult("symbolic-ref", "--quiet", "HEAD");
  const refs = gitRefs(fixture);
  return {
    head: head.status === 0 ? head.stdout.trim() : null,
    branch: branch.status === 0 ? branch.stdout.trim() : null,
    refs,
    index: nulRecords(fixture.gitBinary("ls-files", "-s", "-z")),
    // kompjutr detects exact renames only; ask git for the same.
    status: fixture.git("status", "--porcelain=v2", "--find-renames=100%"),
    worktree: withoutEmpty(readDisk(fixture.dir, ".git"), unmade),
    operation: gitOperation(fixture),
    upstreams: gitUpstreams(fixture, refs),
    originRefs: origin === null ? [] : gitRefs(origin),
  };
}

function withoutEmpty(entries: DiskEntry[], directories: readonly string[]): DiskEntry[] {
  let kept = entries;
  for (const directory of directories) {
    for (
      let path = directory;
      path !== "";
      path = path.slice(0, Math.max(0, path.lastIndexOf("/")))
    ) {
      if (kept.some((entry) => entry.path.startsWith(`${path}/`))) break;
      kept = kept.filter((entry) => entry.path !== path || entry.type !== "dir");
    }
  }
  return kept;
}

function gitRefs(fixture: GitFixture): string[] {
  const output = fixture.git("for-each-ref", "--format=%(refname) %(objectname)");
  return output === "" ? [] : sortedRefs(output.split("\n"));
}

function nulRecords(bytes: Uint8Array): string[] {
  const output = Buffer.from(bytes).toString("utf8");
  return output === "" ? [] : output.split("\0").filter((record) => record !== "");
}

export interface StateDifference {
  field: keyof Snapshot;
  kompjutr: unknown;
  git: unknown;
}

/**
 * Every field that differs, in comparison order. While a rebase is pending,
 * git detaches onto the new base and kompjutr keeps the branch at its
 * original OID (`docs/reference/git-support.md`, `git rebase`), so HEAD, the
 * branch and every HEAD-relative status row are left out; tests/CLAUDE.md
 * fixes exactly this narrowing for the journey harness too.
 */
export function compareSnapshots(kompjutr: Snapshot, git: Snapshot): StateDifference[] {
  const rebasing = kompjutr.operation === "rebase" && git.operation === "rebase";
  const fields: (keyof Snapshot)[] = [
    "operation",
    "refs",
    "head",
    "branch",
    "index",
    "worktree",
    "status",
    "upstreams",
    "originRefs",
  ];
  const differences: StateDifference[] = [];
  for (const field of fields) {
    if (rebasing && (field === "head" || field === "branch")) continue;
    const left = rebasing && field === "status" ? headless(kompjutr.status) : kompjutr[field];
    const right = rebasing && field === "status" ? headless(git.status) : git[field];
    if (JSON.stringify(left) !== JSON.stringify(right)) {
      differences.push({ field, kompjutr: left, git: right });
    }
  }
  return differences;
}

/** Unmerged, untracked and ignored rows: the ones independent of HEAD. */
function headless(status: string): string {
  return status
    .split("\n")
    .filter((line) => line.startsWith("u ") || line.startsWith("? ") || line.startsWith("! "))
    .join("\n");
}
