// The commands the sweep measures, in the order one Durable Object runs them. Every
// round repeats the same work on new content. Rows still grow from round to round, so
// one warm-up round runs unmeasured and the rest go cold, warm, warm, cold: both states
// then sit at the same average age. A cold command runs in a freshly evicted object.

import type { FileEdit, Operation } from "./protocol.js";

export interface SourceFile {
  path: string;
  text: string;
}

export interface Step {
  /** Rounds share the id; the report takes the median. Absent for unmeasured setup. */
  id?: string;
  cold?: boolean;
  round?: number;
  /** Runs against the origin in Node before the step. */
  upstream?: FileEdit[];
  operation: Operation;
}

export interface Sources {
  url: string;
  /** Three disjoint groups, so branches never conflict. */
  work: readonly SourceFile[];
  incoming: readonly SourceFile[];
  topic: readonly SourceFile[];
  /** Measured rounds, a multiple of four. */
  rounds: number;
  ignoredFiles: number;
}

function edits(files: readonly SourceFile[], marker: string): FileEdit[] {
  return files.map(({ path, text }) => ({ path, text: `${text}\n// ${marker}\n` }));
}

/** What round `at` commits on `work` and on its topic branch. */
export function roundEdits(sources: Sources, at: number): { work: FileEdit[]; topic: FileEdit[] } {
  return {
    work: edits(sources.work, `work ${at}`),
    topic: edits(sources.topic, `topic ${at}`),
  };
}

export function topicBranch(at: number): string {
  return `topic-${at}`;
}

function round(sources: Sources, at: number): Step[] {
  const warmUp = at === 0;
  const cold = at % 4 < 2;
  const committed = roundEdits(sources, at);
  const steps: Step[] = [];
  const setup = (operation: Operation): void => {
    steps.push({ operation });
  };
  const measure = (id: string, operation: Operation, upstream?: FileEdit[]): void => {
    steps.push({
      ...(warmUp ? {} : { id, cold, round: at }),
      operation,
      ...(upstream === undefined ? {} : { upstream }),
    });
  };
  const count = sources.work.length;
  const first = sources.work.slice(0, 1);
  const topic = topicBranch(at);
  const root = `/sessions/s${at}`;

  measure("status after a merge", { op: "status", expect: 0 });
  measure("status clean", { op: "status", expect: 0 });
  measure("log -n 20", { op: "log", depth: 20 });
  setup({ op: "write", files: committed.work });
  measure("status, 10 changed", { op: "status", expect: count });
  measure("diff, 10 changed", { op: "diff", expect: count });
  measure("diff summary, 10 changed", { op: "diffSummary", expect: count });
  measure("snapshot, 10 changed", { op: "snapshot" });
  measure("add -A, 10 changed", { op: "addAll" });
  measure("commit, 10 changed", { op: "commit", message: `work ${at}` });
  measure("ahead/behind", { op: "divergence", current: "HEAD", upstream: "origin/main" });
  measure("push", { op: "push", branch: "work" });
  setup({ op: "write", files: edits(first, `restore ${at}`) });
  measure("restore 1 file", { op: "checkout", ref: "HEAD", paths: first.map(({ path }) => path) });
  if (warmUp) setup({ op: "status", expect: 0 });
  setup({ op: "write", files: edits(sources.work, `reset ${at}`) });
  measure("reset --hard, 10 changed", { op: "resetHard" });
  measure("switch branch", { op: "checkout", ref: "main" });
  measure("new branch", { op: "newBranch", name: topic });
  setup({ op: "write", files: committed.topic });
  setup({ op: "addAll" });
  setup({ op: "commit", message: `topic ${at}` });
  measure("worktree add", { op: "worktreeAdd", root, branch: `session-${at}` });
  if (warmUp) setup({ op: "verifyWorktree", root, ref: "origin/main" });
  measure("worktree remove", { op: "worktreeRemove", root });
  measure("fetch, 10 changed", { op: "fetch" }, edits(sources.incoming, `incoming ${at}`));
  measure("fetch, nothing new", { op: "fetch" });
  setup({ op: "checkout", ref: "main" });
  measure("merge, fast-forward", { op: "merge", theirs: "origin/main", fastForwardOnly: true });
  setup({ op: "checkout", ref: topic });
  measure("rebase, 1 commit", { op: "rebase", upstream: "main" });
  setup({ op: "checkout", ref: "work" });
  measure("merge, 3-way", { op: "merge", theirs: "origin/main", fastForwardOnly: false });
  return steps;
}

export function scenario(sources: Sources): Step[] {
  const ignored: Operation = { op: "status", expect: 0 };
  const all = Array.from({ length: sources.rounds + 1 }, (_, at) => at);
  return [
    { id: "new database", cold: true, operation: { op: "construct" } },
    { id: "clone", cold: true, operation: { op: "clone", url: sources.url, depth: null } },
    { operation: { op: "newBranch", name: "work" } },
    ...all.flatMap((at) => round(sources, at)),
    ...["work", ...all.map(topicBranch)].map(
      (branch): Step => ({ operation: { op: "push", branch } }),
    ),
    { operation: { op: "unpack", root: "/repo/node_modules/pkg", files: sources.ignoredFiles } },
    { id: "status, first after 2,000 ignored files", cold: true, operation: ignored },
    ...[true, false, false, true].map(
      (cold, at): Step => ({
        id: "status, 2,000 ignored files",
        cold,
        round: at + 1,
        operation: ignored,
      }),
    ),
    { id: "maintenance", cold: true, operation: { op: "maintenance" } },
    { id: "maintenance, nothing new", cold: false, operation: { op: "maintenance" } },
  ];
}
