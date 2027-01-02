import type { IgnoreMatcher } from "../../ignore/index.js";

// A real `.git` on disk belongs to another tool: kompjutr keeps its repository in SQL.

/** Whether the path is named `.git`, or lies below such an entry. */
export function isGitEntry(path: string): boolean {
  return `/${path}/`.includes("/.git/");
}

/** The directory that holds the topmost `.git` of the path; the repository root is `""`. */
export function gitEntryParent(path: string): string {
  const at = `/${path}/`.indexOf("/.git/");
  return at <= 0 ? "" : path.slice(0, at - 1);
}

/** The path whose presence makes its directory another repository: a `.git` file, or a HEAD in it. */
export function isRepositoryMark(path: string): boolean {
  const parent = gitEntryParent(path);
  return parent !== "" && (path === `${parent}/.git` || path === `${parent}/.git/HEAD`);
}

/** Whether an untracked path is ignored; a repository mark counts as the directory it stands for. */
export function ignoresUntracked(ignores: IgnoreMatcher, path: string): boolean {
  return isRepositoryMark(path)
    ? ignores.ignores(gitEntryParent(path), true)
    : ignores.ignores(path, false);
}
