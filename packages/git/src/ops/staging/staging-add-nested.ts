import { GitError } from "../../common/errors.js";
import { gitParentPath, joinPath } from "../../common/paths.js";
import { gitEntryParent, isGitEntry } from "../worktree/git-entries.js";
import type { GitlinksAbove } from "../worktree/gitlinks.js";
import type { Worktree } from "../worktree/worktree.js";
import type { CompiledPathspecMatcher } from "../worktree/worktree-io.js";

function refuse(directory: string): never {
  throw new GitError(
    "ENESTEDREPO",
    `'${directory}' is another Git repository and cannot be added: ` +
      "submodules are not supported; ignore the directory or remove its .git",
  );
}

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
    private readonly pathspec: CompiledPathspecMatcher | undefined,
    private readonly specs: readonly string[],
  ) {}

  /** Look at the directories that hold a `.git` among the paths. */
  findIn(paths: Iterable<string>): void {
    for (const path of paths) if (isGitEntry(path)) this.inspect(gitEntryParent(path));
  }

  /** Look at the directories above paths the add was given by name, all in one lookup. */
  findAbove(
    paths: Iterable<string>,
    existing: (paths: readonly string[]) => ReadonlySet<string> | null,
  ): void {
    const directories = new Set<string>();
    for (const path of paths) {
      if (isGitEntry(path)) continue;
      for (let parent = gitParentPath(path); parent !== ""; parent = gitParentPath(parent)) {
        if (directories.has(parent)) break;
        directories.add(parent);
      }
    }
    if (directories.size === 0) return;
    const found = existing([...directories].map((directory) => `${directory}/.git`));
    for (const directory of directories) {
      if (found?.has(`${directory}/.git`) !== false) this.inspect(directory);
    }
  }

  inspect(directory: string): void {
    if (directory === "" || this.#nested.has(directory)) return;
    const gitEntry = `${directory}/.git`;
    const nested =
      this.#isRepository(gitEntry) &&
      !this.skips(directory) &&
      !this.gitlinksAbove([gitEntry]).has(gitEntry);
    this.#nested.set(directory, nested);
    if (nested && this.#selects(directory)) refuse(directory);
  }

  staged(path: string): void {
    for (let parent = gitParentPath(path); parent !== ""; parent = gitParentPath(parent)) {
      if (this.#staged.has(parent)) return;
      this.#staged.add(parent);
    }
  }

  /** A pathspec may select files of a repository without its directory. */
  assertNoneStaged(): void {
    for (const [directory, nested] of this.#nested) {
      if (nested && this.#staged.has(directory)) refuse(directory);
    }
  }

  /** Git compares a pathspec as a plain name first, then with the directory's name and its slash. */
  #selects(directory: string): boolean {
    if (this.pathspec === undefined || this.specs.includes(directory)) return true;
    return this.pathspec.matches(`${directory}/`);
  }

  /** As in Git, a directory named `.git` without a HEAD makes no repository. */
  #isRepository(gitEntry: string): boolean {
    const stat = this.worktree.stat(joinPath(this.root, gitEntry));
    if (stat?.type !== "dir") return stat !== null;
    return this.worktree.stat(joinPath(this.root, `${gitEntry}/HEAD`)) !== null;
  }
}
