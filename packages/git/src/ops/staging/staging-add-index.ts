import { gitParentPath, relativeTo } from "../../common/paths.js";
import { type IndexScanOptions, type IndexStore, indexScanOwned } from "../../store/index.js";

const MAX_TRACKED_DIRECTORIES = 50_000;

/** A test for directories that hold a tracked path; it asks the index past the bounded set. */
export function trackedDirectories(index: IndexStore): (path: string) => boolean {
  const directories = new Set<string>();
  for (const { path } of indexScanOwned(index)) {
    let parent = gitParentPath(path);
    while (parent !== "" && !directories.has(parent)) {
      if (directories.size >= MAX_TRACKED_DIRECTORIES)
        return (path) => isTrackedDirectory(index, path);
      directories.add(parent);
      parent = gitParentPath(parent);
    }
  }
  return (path) => directories.has(path);
}

/** Whether the index holds a path below this one; the scan starts past siblings such as `a-b`. */
export function isTrackedDirectory(index: IndexStore, path: string): boolean {
  return hasIndexRow(index, { prefix: path, after: { path: `${path}/`, stage: 3 }, pageSize: 1 });
}

/**
 * The nested roots no index row lies below. A walk enters the others, because their tracked
 * files stay this repository's; what is untracked there is the nested repository's.
 */
export function untrackedRoots(
  index: IndexStore,
  root: string,
  nestedRoots: readonly string[] | undefined,
): string[] {
  return (nestedRoots ?? []).filter((nested) => {
    const path = relativeTo(root, nested);
    return path === null || path === "" || !isTrackedDirectory(index, path);
  });
}

/** Whether the index holds the path, or one below it. */
export function isTrackedPrefix(index: IndexStore, path: string): boolean {
  return hasIndexRow(index, { prefix: path, pageSize: 1 });
}

function hasIndexRow(index: IndexStore, options: IndexScanOptions): boolean {
  const entries = indexScanOwned(index, options);
  try {
    return entries.next().done !== true;
  } finally {
    entries.return?.();
  }
}
