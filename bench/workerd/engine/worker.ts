import {
  createGit,
  type DurableObjectStorageLike,
  type Git,
  Workspace,
} from "../../../packages/do/src/index.js";
import { GC_DONE_MARKER } from "../protocol.js";
import { CountingStorage } from "./counting.js";
import type { Operation, StepRequest, StepResult, VerifyResult } from "./protocol.js";

interface DurableObjectContextLike {
  storage: DurableObjectStorageLike;
  abort(reason?: string): void;
}

const DIR = "/repo";
const MAX_MAINTENANCE_CALLS = 200_000;

/** run.ts is the only caller and builds the body from the same type. */
function isStepRequest(value: unknown): value is StepRequest {
  return typeof value === "object" && value !== null && "operation" in value && "nowMs" in value;
}

function expectCount(what: string, actual: number, expected: number | null): void {
  if (expected !== null && actual !== expected) {
    throw new Error(`${what} reported ${actual} entries, expected ${expected}`);
  }
}

export class EngineBench {
  readonly #context: DurableObjectContextLike;
  readonly #storage: CountingStorage;
  #workspace: Workspace | undefined;
  #now = 0;

  constructor(context: DurableObjectContextLike) {
    this.#context = context;
    this.#storage = new CountingStorage(context.storage);
  }

  async fetch(request: Request): Promise<Response> {
    try {
      switch (new URL(request.url).pathname) {
        case "/gc": {
          const gc: unknown = Reflect.get(globalThis, "gc");
          if (typeof gc !== "function") throw new Error("start workerd with --expose-gc");
          Reflect.apply(gc, globalThis, []);
          console.log(GC_DONE_MARKER);
          return Response.json({});
        }
        case "/evict":
          this.#context.abort("bench eviction");
          return Response.json({});
        case "/verify":
          return Response.json(await this.#verify());
        case "/step": {
          const step: unknown = await request.json();
          if (!isStepRequest(step)) throw new Error("invalid step");
          return Response.json(await this.#step(step));
        }
        default:
          return new Response("not found", { status: 404 });
      }
    } catch (error) {
      const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
      return Response.json({ error: message }, { status: 500 });
    }
  }

  async #step({ operation, nowMs }: StepRequest): Promise<StepResult> {
    this.#now = nowMs;
    // Before the workspace opens, so a cold command pays for its reopening.
    this.#storage.sql.reset();
    const calls = await this.#run(operation);
    return {
      ...this.#storage.sql.totals(),
      calls,
      databaseBytes: Number(Reflect.get(this.#context.storage.sql, "databaseSize")),
    };
  }

  #open(): Workspace {
    this.#workspace ??= new Workspace({
      storage: this.#storage,
      git: createGit(),
      now: () => this.#now,
      defaultGitIdentity: { name: "Bench", email: "bench@example.com" },
    });
    void this.#workspace.git;
    return this.#workspace;
  }

  async #run(operation: Operation): Promise<number> {
    const workspace = this.#open();
    if (operation.op === "construct") return 1;
    if (operation.op === "write") {
      const encoder = new TextEncoder();
      await workspace.fs.writeFiles(
        operation.files.map(({ path, text }) => ({
          path: `${DIR}/${path}`,
          content: encoder.encode(text),
        })),
      );
      return 1;
    }
    if (operation.op === "unpack") {
      const encoder = new TextEncoder();
      const files = Array.from({ length: operation.files }, (_, at) => ({
        path: `${operation.root}/p${Math.floor(at / 20)}/f${at}.js`,
        content: encoder.encode(`export const value${at} = ${at};\n`.repeat(30)),
      }));
      await workspace.fs.writeFiles(files);
      return 1;
    }
    return this.#git(workspace.git, operation);
  }

  async #git(
    git: Git,
    operation: Exclude<Operation, { op: "construct" | "write" | "unpack" }>,
  ): Promise<number> {
    const dir = DIR;
    switch (operation.op) {
      case "clone":
        await git.clone({
          url: operation.url,
          dir,
          ...(operation.depth === null ? {} : { depth: operation.depth }),
        });
        return 1;
      case "status":
        expectCount("status", (await git.status({ dir })).length, operation.expect);
        return 1;
      case "log":
        await git.log({ dir, depth: operation.depth });
        return 1;
      case "diff":
        expectCount(
          "diff",
          (await git.diff({ dir, ref: "HEAD" })).split("\ndiff --git ").length,
          operation.expect,
        );
        return 1;
      case "diffSummary":
        expectCount(
          "diffSummary",
          (await git.diffSummary({ dir, ref: "HEAD" })).length,
          operation.expect,
        );
        return 1;
      case "addAll":
        await git.add({ dir, paths: ["."], all: true });
        return 1;
      case "commit":
        await git.commit({ dir, message: operation.message });
        return 1;
      case "snapshot": {
        const head = await git.revParse({ dir, ref: "HEAD" });
        await git.withScratchIndex({ dir, name: "snapshot" }, (index) => {
          index.readTree({ tree: head });
          index.add({ paths: ["."], all: true });
          return index.commitTree({ tree: index.writeTree(), parent: [head], message: "snapshot" });
        });
        return 1;
      }
      case "divergence":
        await git.divergence({ dir, current: operation.current, upstream: operation.upstream });
        return 1;
      case "push": {
        const result = await git.push({ dir, remote: "origin", ref: operation.branch });
        if (!result.ok) throw new Error(`push failed: ${JSON.stringify(result)}`);
        return 1;
      }
      case "fetch":
        await git.fetch({
          dir,
          remote: "origin",
          refspecs: [{ source: "refs/heads/*", destination: "refs/remotes/origin/*", force: true }],
        });
        return 1;
      case "checkout":
        await git.checkout({
          dir,
          ref: operation.ref,
          ...(operation.paths === undefined ? {} : { paths: operation.paths }),
        });
        return 1;
      case "newBranch":
        await git.branch({ dir, name: operation.name, checkout: true });
        return 1;
      case "resetHard":
        await git.reset({ dir, hard: true });
        return 1;
      case "worktreeAdd":
        await git.worktreeAdd({
          dir,
          root: operation.root,
          target: { kind: "new-branch", name: operation.branch, startPoint: "origin/main" },
        });
        return 1;
      case "worktreeRemove":
        await git.worktreeRemove({ dir, root: operation.root });
        return 1;
      case "verifyWorktree": {
        const wanted = await git.revParse({ dir, ref: `${operation.ref}^{tree}` });
        const actual = await this.#hashWorktree(operation.root);
        if (actual !== wanted) throw new Error(`${operation.root} is ${actual}, not ${wanted}`);
        return 1;
      }
      case "merge":
        await git.merge({
          dir,
          theirs: operation.theirs,
          fastForwardOnly: operation.fastForwardOnly,
        });
        return 1;
      case "rebase":
        await git.rebase({ dir, upstream: operation.upstream });
        return 1;
      case "maintenance":
        for (let calls = 1; calls <= MAX_MAINTENANCE_CALLS; calls++) {
          if ((await git.maintenance({ dir })).status === "complete") return calls;
        }
        throw new Error("maintenance did not complete");
    }
  }

  /** Without `all`, so `add` reads every file instead of the paths the index tracker names. */
  async #hashWorktree(dir: string): Promise<string> {
    const git = this.#open().git;
    const head = await git.revParse({ dir, ref: "HEAD" });
    return git.withScratchIndex({ dir, name: "verify" }, (index) => {
      index.readTree({ tree: head });
      index.add({ paths: ["."] });
      return index.writeTree();
    });
  }

  async #verify(): Promise<VerifyResult> {
    const git = this.#open().git;
    const worktreeTree = await this.#hashWorktree(DIR);
    return {
      head: await git.revParse({ dir: DIR, ref: "HEAD" }),
      main: await git.revParse({ dir: DIR, ref: "refs/heads/main" }),
      tree: await git.revParse({ dir: DIR, ref: "HEAD^{tree}" }),
      worktreeTree,
      trackedFiles: (await git.lsFiles({ dir: DIR })).length,
      changes: (await git.status({ dir: DIR })).length,
    };
  }
}

export default {
  fetch(): Response {
    return new Response("not found", { status: 404 });
  },
};
