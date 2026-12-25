// Commands that put a new file in place of an old one, as GNU sed and patch do.

import { dirname, join } from "../../../fs/path.js";
import type { Stat } from "../../../fs/types.js";
import type { BoundedFs } from "./bounded.js";

/** Whether writing into `path` would change what another name shows. */
export function isShared(stat: Stat | null): boolean {
  return stat?.type === "symlink" || (stat?.nlink ?? 1) > 1;
}

/** Replaces the name. The file it named, or the target of a link, keeps its content. */
export function replaceFile(
  fs: BoundedFs,
  path: string,
  chunks: Iterable<Uint8Array>,
  mode: number | null,
): void {
  let staged: string;
  do {
    staged = join(dirname(path), `.new-${crypto.randomUUID()}`);
  } while (fs.stat(staged) !== null);
  try {
    fs.writeFileStream(staged, chunks);
    if (mode !== null) fs.chmod(staged, mode & 0o7777);
    fs.rename(staged, path);
  } catch (error) {
    fs.discardStaged([staged]);
    throw error;
  }
}
