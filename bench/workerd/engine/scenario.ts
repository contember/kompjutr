// The commands the sweep measures, in the order one Durable Object runs them. Every
// round repeats the same work on new content, so rounds are comparable: even rounds
// evict the object before each measured command, odd rounds keep it warm.

import type { FileEdit, Operation } from "./protocol.js";

export interface SourceFile {
  path: string;
  text: string;
}

export interface Step {
  /** Rounds share the id; the report takes the median. Absent for unmeasured setup. */
  id?: string;
  cold?: boolean;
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
  rounds: number;
  ignoredFiles: number;
}

function edits(files: readonly SourceFile[], marker: string): FileEdit[] {
  return files.map(({ path, text }) => ({ path, text: `${text}\n// ${marker}\n` }));
}

function round(sources: Sources, at: number): Step[] {
  const cold = at % 2 === 0;
  const steps: Step[] = [];
  const setup = (operation: Operation): void => {
    steps.push({ operation });
  };
  const measure = (id: string, operation: Operation, upstream?: FileEdit[]): void => {
    steps.push({ id, cold, operation, ...(upstream === undefined ? {} : { upstream }) });
  };
  const count = sources.work.length;
  const first = sources.work.slice(0, 1);
  const topic = `topic-${at}`;
  const root = `/sessions/s${at}`;

  measure("status clean", { op: "status", expect: 0 });
  measure("log -n 20", { op: "log", depth: 20 });
  setup({ op: "write", files: edits(sources.work, `work ${at}`) });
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
  setup({ op: "write", files: edits(sources.work, `reset ${at}`) });
  measure("reset --hard, 10 changed", { op: "resetHard" });
  measure("switch branch", { op: "checkout", ref: "main" });
  measure("new branch", { op: "newBranch", name: topic });
  setup({ op: "write", files: edits(sources.topic, `topic ${at}`) });
  setup({ op: "addAll" });
  setup({ op: "commit", message: `topic ${at}` });
  measure("worktree add", { op: "worktreeAdd", root, branch: `session-${at}` });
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
  return [
    { id: "new database", cold: true, operation: { op: "construct" } },
    { id: "clone", cold: true, operation: { op: "clone", url: sources.url, depth: null } },
    { operation: { op: "newBranch", name: "work" } },
    ...Array.from({ length: sources.rounds }, (_, at) => round(sources, at)).flat(),
    { operation: { op: "push", branch: "work" } },
    { operation: { op: "unpack", root: "/repo/node_modules/pkg", files: sources.ignoredFiles } },
    { id: "status, ignored files added", cold: true, operation: ignored },
    { id: "status, ignored files added", cold: false, operation: ignored },
    { id: "maintenance", cold: true, operation: { op: "maintenance" } },
    { id: "maintenance, nothing new", cold: false, operation: { op: "maintenance" } },
  ];
}
