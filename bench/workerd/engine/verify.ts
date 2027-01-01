// Builds with native Git, from the edits alone, every commit the engine should have made,
// and compares it with what the engine pushed.

import { join } from "node:path";

import { git } from "./origin.js";
import type { FileEdit } from "./protocol.js";
import { roundEdits, type Sources, topicBranch } from "./scenario.js";

/** `mains[0]` is the cloned commit, `mains[n + 1]` what round `n` fetched. */
export function verifyHistory(
  bare: string,
  temporary: string,
  sources: Sources,
  mains: readonly string[],
): { work: string; workTree: string } {
  // First, while the origin holds only what the engine pushed.
  git(bare, ["fsck", "--strict", "--no-dangling"]);

  const resolve = (name: string): string => git(bare, ["rev-parse", name]);
  const main = (at: number): string => {
    const oid = mains[at];
    if (oid === undefined) throw new Error(`round ${at} fetched nothing`);
    return oid;
  };
  const treeOf = (base: string, files: readonly FileEdit[]): string => {
    const index = { GIT_INDEX_FILE: join(temporary, "verify-index") };
    git(bare, ["read-tree", base], "", index);
    const entries = files.map(({ path, text }) => {
      const oid = git(bare, ["hash-object", "-w", "--stdin"], text);
      return `100644 ${oid}\t${path}\0`;
    });
    git(bare, ["update-index", "-z", "--index-info"], entries.join(""), index);
    return git(bare, ["write-tree"], "", index);
  };
  const check = (commit: string, what: string, tree: string, parents: string[]): void => {
    const actual = git(bare, ["show", "-s", "--format=%T %P", commit]);
    const expected = [tree, ...parents].join(" ");
    if (actual !== expected) throw new Error(`${what} is ${actual}, native Git has ${expected}`);
  };

  const work = resolve("refs/heads/work");
  const workTree = resolve(`${work}^{tree}`);
  let tip = work;
  for (let at = sources.rounds; at >= 0; at--) {
    const edits = roundEdits(sources, at);
    const upstream = main(at + 1);
    check(`refs/heads/${topicBranch(at)}`, `rebase ${at}`, treeOf(upstream, edits.topic), [
      upstream,
    ]);
    const commit = resolve(`${tip}^1`);
    check(tip, `merge ${at}`, treeOf(upstream, edits.work), [commit, upstream]);
    const previous = resolve(`${commit}^1`);
    check(commit, `commit ${at}`, treeOf(main(at), edits.work), [previous]);
    tip = previous;
  }
  if (tip !== main(0)) throw new Error(`work starts at ${tip}, not at the cloned ${main(0)}`);
  return { work, workTree };
}
