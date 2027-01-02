// Which nested repositories a checkout has to stay out of. As in Git, a file the outer
// repository tracks is its own even when another repository was made around it later.

import { isTreeMode } from "../../common/objects.js";
import { joinPath, relativeTo } from "../../common/paths.js";
import type { Repository } from "../repository/repository.js";
import type { Worktree } from "../worktree/worktree.js";

export interface NestedScope {
  /** Roots nothing may be written to or removed from. */
  foreign: string[];
  /** Roots that hold files of this checkout: those are restored, the directory itself stays. */
  shared: string[];
}

/** `target` is the tree a checkout writes, or `"index"` when the index is its own source. */
export function nestedScope(
  repo: Repository,
  worktree: Worktree,
  target: string | null | "index",
  roots: readonly string[],
): NestedScope {
  const scope: NestedScope = { foreign: [], shared: [] };
  for (const root of roots) {
    // A registered repository whose directory is gone has nothing left to protect.
    if (!isStandingRoot(repo, worktree, root)) continue;
    const path = relativeTo(repo.root, root);
    const shared = path !== null && path !== "" && isShared(repo, target, path);
    scope[shared ? "shared" : "foreign"].push(root);
  }
  return scope;
}

/** Whether a repository stands at `root`; what a symlink above it leads to is somewhere else. */
export function isStandingRoot(repo: Repository, worktree: Worktree, root: string): boolean {
  const path = relativeTo(repo.root, root);
  if (path === null) return false;
  for (let at = path.indexOf("/"); at !== -1; at = path.indexOf("/", at + 1)) {
    if (worktree.stat(joinPath(repo.root, path.slice(0, at)))?.type !== "dir") return false;
  }
  return worktree.stat(root)?.type === "dir";
}

function isShared(repo: Repository, target: string | null | "index", path: string): boolean {
  const index = indexHolds(repo, path);
  if (index === "leaf") return false;
  if (target === null || target === "index") return index === "directory";
  const wanted = treeHolds(repo, target, path);
  // A file or submodule there would take the whole nested repository with it.
  if (wanted === "leaf") return false;
  return wanted === "directory" || index === "directory";
}

type Held = "directory" | "leaf" | "nothing";

/** What `path` is to the index; an entry above it counts as a leaf. */
function indexHolds(repo: Repository, path: string): Held {
  for (const prefix of selfAndParents(path)) {
    for (const entry of repo.checkout.indexScan({ prefix, pageSize: 1 })) {
      if (entry.path === prefix) return "leaf";
      if (prefix === path) return "directory";
      break;
    }
  }
  return "nothing";
}

function treeHolds(repo: Repository, tree: string, path: string): Held {
  for (const prefix of selfAndParents(path)) {
    const entry = repo.resolveTreePath(tree, prefix);
    if (entry === null) continue;
    if (!isTreeMode(entry.mode)) return "leaf";
    return prefix === path ? "directory" : "nothing";
  }
  return "nothing";
}

function* selfAndParents(path: string): Generator<string> {
  for (let at = path.length; at > 0; at = path.lastIndexOf("/", at - 1)) yield path.slice(0, at);
}
