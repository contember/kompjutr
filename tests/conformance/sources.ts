// Third-party suites the conformance job runs. They are fetched at a pinned
// commit into a scratch directory on every run and never committed: BusyBox is
// GPLv2, and the repository copies no GPL test code (ADR-0027).

import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

export interface PinnedSource {
  readonly name: "busybox" | "oils";
  /** Tried in order; the commit check below makes any mirror as good as the origin. */
  readonly urls: readonly string[];
  /** What `git fetch` asks for: the commit itself, or a tag naming it. */
  readonly ref: string;
  readonly commit: string;
}

export const SOURCES: readonly PinnedSource[] = [
  {
    name: "busybox",
    // The GitHub mirror first: git.busybox.net is often unreachable from CI
    // runners, and a failed connect there costs over two minutes.
    urls: ["https://github.com/mirror/busybox", "https://git.busybox.net/busybox"],
    ref: "9c79b6b1c7fea130d4bbff20d574b3496a1d9322",
    commit: "9c79b6b1c7fea130d4bbff20d574b3496a1d9322",
  },
  {
    name: "oils",
    urls: ["https://github.com/oils-for-unix/oils.git"],
    ref: "d114978ca467143f171a835cbcbe8ab6ccc009a7",
    commit: "d114978ca467143f171a835cbcbe8ab6ccc009a7",
  },
];

/** Fetch every source into `root/<name>` unless it is already there at its commit. */
export function fetchSources(root: string): void {
  for (const source of SOURCES) {
    const directory = join(root, source.name);
    if (headOf(directory) === source.commit) continue;
    mkdirSync(directory, { recursive: true });
    git(directory, ["init", "--quiet"]);
    const fetched = source.urls.some((url) =>
      tryGit(directory, ["fetch", "--quiet", "--depth", "1", url, source.ref]),
    );
    if (!fetched) {
      throw new Error(
        `${source.name}: no source served ${source.commit} (tried ${source.urls.join(", ")})`,
      );
    }
    git(directory, ["checkout", "--quiet", "--detach", "FETCH_HEAD"]);
    const head = headOf(directory);
    if (head !== source.commit) {
      throw new Error(`${source.name}: fetched ${head ?? "nothing"}, expected ${source.commit}`);
    }
  }
}

function headOf(directory: string): string | null {
  const run = spawnSync("git", ["-C", directory, "rev-parse", "HEAD"], { encoding: "utf8" });
  return run.status === 0 ? run.stdout.trim() : null;
}

function tryGit(directory: string, args: readonly string[]): boolean {
  return spawnSync("git", ["-C", directory, ...args], { stdio: "inherit" }).status === 0;
}

function git(directory: string, args: readonly string[]): void {
  if (!tryGit(directory, args)) throw new Error(`git ${args.join(" ")} failed in ${directory}`);
}
