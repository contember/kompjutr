// What lies below a gitlink belongs to the submodule, which is never checked out: it is
// neither untracked nor something to stage or remove.

import { gitParentPath } from "../../common/paths.js";
import { comparePaths } from "../../common/streams.js";
import type { IndexStore } from "../../store/index.js";

const REMEMBERED_ANCESTORS = 10_000;

/** Which of `paths` lie below a gitlink of the index, each with that gitlink. */
export type GitlinksAbove = (paths: readonly string[]) => ReadonlyMap<string, string>;

/** One lookup per batch of paths, and none when their directories were asked about before. */
export function indexGitlinksAbove(index: IndexStore): GitlinksAbove {
  const known = new Map<string, boolean>();
  return (paths) => {
    if (known.size > REMEMBERED_ANCESTORS) known.clear();
    const unknown = new Set<string>();
    for (const path of paths) {
      for (let parent = gitParentPath(path); parent !== ""; parent = gitParentPath(parent)) {
        if (known.has(parent) || unknown.has(parent)) break;
        unknown.add(parent);
      }
    }
    if (unknown.size > 0) {
      const gitlinks = index.indexGitlinks(unknown);
      for (const path of unknown) known.set(path, gitlinks.has(path));
    }
    const below = new Map<string, string>();
    for (const path of paths) {
      for (let parent = gitParentPath(path); parent !== ""; parent = gitParentPath(parent)) {
        if (known.get(parent) === true) below.set(path, parent);
      }
    }
    return below;
  };
}

/** The gitlinks a path-ordered scan can still meet something below. */
export class OpenGitlinks {
  readonly #open: { prefix: string; end: string }[] = [];

  add(path: string): void {
    this.#open.push({ prefix: `${path}/`, end: `${path}0` });
  }

  covers(path: string): boolean {
    for (let last = this.#open.at(-1); last !== undefined; last = this.#open.at(-1)) {
      if (comparePaths(path, last.end) < 0) break;
      this.#open.pop();
    }
    return this.#open.some((gitlink) => path.startsWith(gitlink.prefix));
  }
}
