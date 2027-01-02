import { GitFixture } from "../git.js";
import type { GitServer } from "../http-backend.js";
import { startGitServer } from "../http-backend.js";
import { writeFile } from "./disk.js";
import { createEngine, type Engine, type EngineKind } from "./engine.js";
import { contentBytes, type Op, type WorldStart } from "./ops.js";
import { CLEAN, type Outcome } from "./outcome.js";
import { applyGit } from "./world-git.js";
import { applyKompjutr, capture } from "./world-kompjutr.js";

export type { Outcome, OutcomeKind } from "./outcome.js";

export interface DifferentialWorld {
  readonly start: WorldStart;
  readonly engine: Engine;
  readonly mirror: GitFixture;
  readonly origins: { kompjutr: GitFixture; git: GitFixture } | null;
  applyKompjutr(op: Op): Promise<Outcome>;
  applyGit(op: Op): Outcome;
  dispose(): Promise<void>;
}

/** What a cloned world's origin holds before either side clones it. */
function seedOrigin(seed: GitFixture): void {
  seed.write("README.md", "seed\n").write("dir/x.txt", "alpha\nbeta\ngamma\n");
  seed.commit("seed");
  seed.git("checkout", "-q", "-b", "feature");
  seed.write("dir/y.txt", "feature\n").commit("feature work");
  seed.git("checkout", "-q", "main");
  seed.write("README.md", "seed\nmain\n").commit("main work");
}

/** Git makes an empty directory for a gitlink; kompjutr makes none. */
export const GITLINK_PATHS = ["sub", "libs/dep", "vendor/only"];

/** The same, each beside a path it matches as a pattern. */
const GITLINK_PATTERNS = ["s*", "[x]/dep", "v?/only"];

export function gitlinkPaths(start: WorldStart): readonly string[] {
  if (start === "clone-gitlink-patterns") return GITLINK_PATTERNS;
  return start === "clone-gitlinks" ? GITLINK_PATHS : [];
}

/** Gitlinks at the root and below: changed, dropped and added between the branches. */
function seedGitlinks(seed: GitFixture, [root, below, added]: readonly string[]): void {
  const link = (path = "", digit: string): void => {
    seed.git("update-index", "--add", "--cacheinfo", `160000,${digit.repeat(40)},${path}`);
  };
  link(root, "1");
  link(below, "2");
  seed.git("commit", "-q", "-m", "submodules");
  seed.git("checkout", "-q", "feature");
  link(root, "3");
  link(added, "4");
  seed.git("commit", "-q", "-m", "other submodules");
  seed.git("checkout", "-q", "main");
}

export async function createWorld(
  start: WorldStart,
  kind: EngineKind = "local",
): Promise<DifferentialWorld> {
  const fixtures: GitFixture[] = [];
  const track = (fixture: GitFixture): GitFixture => {
    fixtures.push(fixture);
    return fixture;
  };
  const engine = createEngine(kind);
  let server: GitServer | null = null;
  let origins: DifferentialWorld["origins"] = null;
  let peers: { kompjutr: GitFixture; git: GitFixture } | null = null;
  const release = async (): Promise<void> => {
    try {
      await server?.close();
    } finally {
      for (const fixture of fixtures) fixture.dispose();
      engine.dispose();
    }
  };

  let mirror: GitFixture;
  try {
    mirror = track(new GitFixture());
    if (start.startsWith("clone")) {
      const seed = track(new GitFixture().init());
      seedOrigin(seed);
      if (start === "clone-gitlink-patterns") {
        seed
          .write("sx/a.txt", "one\n")
          .write("x/dep/a.txt", "one\n")
          .write("vx/only/a.txt", "one\n");
        seed.commit("siblings");
      }
      if (start !== "clone") seedGitlinks(seed, gitlinkPaths(start));
      origins = { kompjutr: track(bareClone(seed)), git: track(bareClone(seed)) };
      peers = { kompjutr: track(new GitFixture()), git: track(new GitFixture()) };
      peers.kompjutr.git("clone", "-q", origins.kompjutr.dir, ".");
      peers.git.git("clone", "-q", origins.git.dir, ".");
      server = await startGitServer(origins.kompjutr.dir);
      // kompjutr's clone defaults are shallow, single-branch and tagless;
      // ask for the shape `git clone` produces.
      await engine.git.clone({
        url: server.url,
        dir: "/",
        depth: 0,
        singleBranch: false,
        noTags: false,
      });
      mirror.git("clone", "-q", origins.git.dir, ".");
      mirror.git("config", "core.autocrlf", "false");
    } else {
      await engine.git.init();
      // `init` leaves the index tracker unsealed, and ops over one skip the sparse paths.
      if (start === "init") await engine.git.status();
      mirror.init("main");
    }
    // kompjutr's integrations detect no renames, a documented difference.
    mirror.git("config", "merge.renames", "false");
  } catch (error) {
    await release();
    throw error;
  }

  const world: DifferentialWorld = {
    start,
    engine,
    mirror,
    origins,
    async applyKompjutr(op) {
      if (op.op === "reopen") {
        engine.reopen();
        return CLEAN;
      }
      if (op.op === "peerCommit") return peerCommit(peers?.kompjutr, op);
      return capture(() => applyKompjutr(engine, op));
    },
    applyGit(op) {
      if (op.op === "peerCommit") return peerCommit(peers?.git, op);
      return applyGit(mirror, op);
    },
    dispose: release,
  };
  return world;
}

function bareClone(source: GitFixture): GitFixture {
  const bare = new GitFixture();
  bare.git("clone", "--bare", "-q", source.dir, ".");
  return bare;
}

/** Real git plays the colleague on one side; both sides get the same commit. */
function peerCommit(peer: GitFixture | undefined, op: Extract<Op, { op: "peerCommit" }>): Outcome {
  if (peer === undefined) throw new Error("peerCommit needs a cloned world");
  peer.git("fetch", "-q", "origin");
  const remote = `origin/${op.branch}`;
  const exists = peer.gitResult("rev-parse", "--verify", "--quiet", remote).status === 0;
  peer.git("checkout", "-q", "-B", op.branch, exists ? remote : "origin/main");
  writeFile(peer.dir, op.path, contentBytes(op.content), false);
  peer.git("add", "-A");
  peer.git("commit", "-q", "--allow-empty", "-m", op.message);
  peer.git("push", "-q", "origin", op.branch);
  return CLEAN;
}
