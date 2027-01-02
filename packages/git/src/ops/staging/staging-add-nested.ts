import { GitError } from "../../common/errors.js";
import { gitParentPath, joinPath } from "../../common/paths.js";
import { gitEntryParent, isGitEntry } from "../worktree/git-entries.js";
import type { GitlinksAbove } from "../worktree/gitlinks.js";
import type { Worktree } from "../worktree/worktree.js";
import type { CompiledPathspecMatcher } from "../worktree/worktree-io.js";

/**
 * The other repositories an add meets. Git would store each as a submodule link, which
 * kompjutr does not make, so an add that selects one or a new file in it fails.
 */
export class NestedRepositories {
  readonly #nested = new Map<string, boolean>();
  readonly #staged = new Set<string>();

  constructor(
    private readonly worktree: Worktree,
    private readonly root: string,
    private readonly gitlinksAbove: GitlinksAbove,
    /** Whether the add passes over the directory. It is asked before anything below is staged. */
    private readonly skips: (directory: string) => boolean,
  ) {}

  /** Look at the directories that hold a `.git` among the paths. */
  findIn(paths: Iterable<string>): void {
    for (const path of paths) if (isGitEntry(path)) this.inspect(gitEntryParent(path));
  }

  /** Look at the directories above paths the add was given by name. */
  findAbove(paths: Iterable<string>): void {
    for (const path of paths) {
      if (isGitEntry(path)) continue;
      for (let parent = gitParentPath(path); parent !== ""; parent = gitParentPath(parent)) {
        if (this.#nested.has(parent)) break;
        this.inspect(parent);
      }
    }
  }

  inspect(directory: string): void {
    if (directory === "" || this.#nested.has(directory)) return;
    const gitEntry = `${directory}/.git`;
    this.#nested.set(
      directory,
      this.#isRepository(gitEntry) &&
        !this.skips(directory) &&
        !this.gitlinksAbove([gitEntry]).has(gitEntry),
    );
  }

  staged(path: string): void {
    for (let parent = gitParentPath(path); parent !== ""; parent = gitParentPath(parent)) {
      if (this.#staged.has(parent)) return;
      this.#staged.add(parent);
    }
  }

  assertNoneSelected(pathspec: CompiledPathspecMatcher | undefined): void {
    for (const [directory, nested] of this.#nested) {
      if (!nested) continue;
      if (pathspec?.matches(directory) === false && !this.#staged.has(directory)) continue;
      throw new GitError(
        "ENESTEDREPO",
        `'${directory}' is another Git repository and cannot be added: ` +
          "submodules are not supported; ignore the directory or remove its .git",
      );
    }
  }

  /** As in Git, a directory named `.git` without a HEAD makes no repository. */
  #isRepository(gitEntry: string): boolean {
    const stat = this.worktree.stat(joinPath(this.root, gitEntry));
    if (stat?.type !== "dir") return stat !== null;
    return this.worktree.stat(joinPath(this.root, `${gitEntry}/HEAD`)) !== null;
  }
}
