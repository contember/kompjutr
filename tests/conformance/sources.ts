// Third-party suites the conformance job runs. They are fetched at a pinned
// commit into a scratch directory on every run and never committed: BusyBox is
// GPLv2, and the repository copies no GPL test code (ADR-0027).

import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

export interface PinnedSource {
  readonly name: "busybox" | "oils";
  readonly url: string;
  /** What `git fetch` asks for: the commit itself, or a tag naming it. */
  readonly ref: string;
  readonly commit: string;
}

export const SOURCES: readonly PinnedSource[] = [
  {
    name: "busybox",
    url: "https://git.busybox.net/busybox",
    ref: "9c79b6b1c7fea130d4bbff20d574b3496a1d9322",
    commit: "9c79b6b1c7fea130d4bbff20d574b3496a1d9322",
  },
  {
    name: "oils",
    url: "https://github.com/oils-for-unix/oils.git",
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
    git(directory, ["fetch", "--quiet", "--depth", "1", source.url, source.ref]);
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

function git(directory: string, args: readonly string[]): void {
  const run = spawnSync("git", ["-C", directory, ...args], { stdio: "inherit" });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")} failed in ${directory}`);
}
