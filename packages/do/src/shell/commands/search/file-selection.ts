// Which files of a walked directory are searched: grep's `--include` and
// `--exclude`, and rg's `-g`, `-t` and hidden files.

import { compileIncludeGlob } from "../../exec/glob.js";
import type { OverrideGlobs } from "./rg-globs.js";

export interface FileSelection {
  /** What the name of every wanted file ends with, for the query to narrow by; may be empty. */
  readonly suffix: string;
  /** The test for the files below `root`, a real path the output names `operand`. */
  under(root: string, operand: string): (path: string) => boolean;
}

export function grepSelection(
  include: readonly string[],
  exclude: readonly string[],
): FileSelection {
  const included = include.map(compileIncludeGlob);
  const excluded = exclude.map(compileIncludeGlob);
  return {
    suffix: commonSuffix(include),
    under: () => (path) =>
      !excluded.some((glob) => glob.test(path)) &&
      (included.length === 0 || included.some((glob) => glob.test(path))),
  };
}

/** Directories remembered at a time; a walk goes through them in path order. */
const REMEMBERED_MAX = 1_000;

export function rgSelection(options: {
  readonly globs: OverrideGlobs;
  /** The globs of `-t`, matched against the name; empty without one. */
  readonly types: readonly string[];
  readonly skipHidden: boolean;
  /** The real path of the working directory, which a glob with a `/` starts at. */
  readonly workingDirectory: () => string;
}): FileSelection {
  const { globs, skipHidden } = options;
  const types = options.types.map(compileIncludeGlob);
  const isHidden = (name: string): boolean => skipHidden && name.startsWith(".");

  const under = (root: string, operand: string): ((path: string) => boolean) => {
    const start = root === "/" ? 1 : root.length + 1;
    const typed = operand === "" || operand.endsWith("/") ? operand : `${operand}/`;
    // As rg names a path to its globs: as typed, but from the working directory.
    const named = typed.replace(/^(?:\.\/){1,2}/, "");
    let prefix = named;
    // Asked only when it matters: it may cost a lookup.
    if (!globs.isEmpty && named.startsWith("/")) {
      const directory = options.workingDirectory();
      const above = directory === "/" ? "/" : `${directory}/`;
      if (named.startsWith(above)) prefix = named.slice(above.length);
    }
    const entered = new Map<string, boolean>();

    const enters = (directory: string): boolean => {
      if (directory === "") return true;
      const known = entered.get(directory);
      if (known !== undefined) return known;
      const slash = directory.lastIndexOf("/");
      let isEntered = enters(directory.slice(0, Math.max(slash, 0)));
      if (isEntered) {
        const verdict = globs.verdict(prefix + directory, true);
        isEntered =
          verdict === null ? !isHidden(directory.slice(slash + 1)) : verdict === "include";
      }
      if (entered.size >= REMEMBERED_MAX) entered.clear();
      entered.set(directory, isEntered);
      return isEntered;
    };

    return (path) => {
      const below = path.slice(start);
      const slash = below.lastIndexOf("/");
      if (!enters(below.slice(0, Math.max(slash, 0)))) return false;
      const verdict = globs.verdict(prefix + below, false);
      if (verdict !== null) return verdict === "include";
      if (types.length > 0) return types.some((type) => type.test(path));
      return !isHidden(below.slice(slash + 1));
    };
  };
  const wanted = globs.including.length > 0 ? globs.including : options.types;
  return { suffix: commonSuffix(wanted), under };
}

/** What a single glob asks a name to end with: `*.ts` gives `.ts`. */
function commonSuffix(globs: readonly string[]): string {
  const [only] = globs;
  if (only === undefined || globs.length > 1) return "";
  return /[^*?[\]{},\\/]*$/.exec(only)?.[0] ?? "";
}
