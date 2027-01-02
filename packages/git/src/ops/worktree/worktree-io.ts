// Stable facade for worktree walking, hashing, and dirty-path detection.

export {
  hasGlobSyntax,
  type Pathspec,
  pathspecPath,
  resolveDirectoryPathspec,
  resolvePathspec,
  withoutClosingSlash,
} from "./pathspec-prefix.js";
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
  MAX_COMPILED_PATHS,
  requirePathspecsMatched,
} from "./worktree-io-pathspec.js";
export {
  type WorktreePath,
  walkWorktree,
  walkWorktreeEntriesStream,
  walkWorktreeStream,
} from "./worktree-io-walk.js";
