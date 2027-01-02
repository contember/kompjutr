// Stable facade for worktree walking, hashing, and dirty-path detection.

export {
  type DirtyPathLimits,
  dirtyPathStream,
  dirtyPaths,
} from "./worktree-io-dirty.js";
export {
  createWorktreeHashCursor,
  type HashedPath,
  hashExactWorktreePaths,
  hashWorktreePath,
  hashWorktreePaths,
  indexEntryFor,
  indexMatchesStat,
  type WorktreeHashCursor,
} from "./worktree-io-hash.js";
export {
  type CompiledPathspecMatcher,
  compilePathspecs,
  hasGlobSyntax,
  MAX_COMPILED_PATHS,
  requirePathspecsMatched,
  restorePatternSlash,
} from "./worktree-io-pathspec.js";
export {
  type WorktreePath,
  walkWorktree,
  walkWorktreeEntriesStream,
  walkWorktreeStream,
} from "./worktree-io-walk.js";
