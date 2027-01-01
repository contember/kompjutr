// The filesystem slice the git core consumes. It stays synchronous because
// every hot path runs inside one Durable Object turn.

import type { Dirent, EntryType, GitDrive, Stat, WriteEntry } from "@kompjutr/drive";

export type WorktreeEntryType = EntryType;
export type WorktreeStat = Stat;
export type WorktreeDirent = Dirent;

export type Worktree = Pick<
  GitDrive,
  | "mutationScope"
  | "stat"
  | "realpath"
  | "readFile"
  | "readRange"
  | "readFileStream"
  | "readlink"
  | "readdir"
  | "scan"
  | "scanStream"
  | "discoverFiles"
  | "readFileHandles"
  | "readFiles"
  | "glob"
  | "writeFile"
  | "createFile"
  | "writeRange"
  | "symlink"
  | "unlink"
  | "rmdir"
  | "chmod"
  | "writeFiles"
  | "makeDirectories"
  | "removeFiles"
>;

/** Write tracked files the way Git does: a new file each, so an untracked hard link keeps its content. */
export function replaceFiles(worktree: Worktree, entries: readonly WriteEntry[]): void {
  worktree.writeFiles(entries, { replace: true });
}

/** The git tree mode for a working-tree entry. */
export function gitModeFor(stat: WorktreeStat): string {
  if (stat.type === "symlink") return "120000";
  if (stat.type === "dir") return "40000";
  return (stat.mode & 0o111) !== 0 ? "100755" : "100644";
}

/** The filesystem mode a git tree mode should be materialised with. */
export function fileModeFor(gitMode: string): number {
  return gitMode === "100755" ? 0o755 : 0o644;
}
