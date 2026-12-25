// Which entries of a copy go in one batch, and which one is refused.

import { filesystemError as fsError } from "../errors.js";
import type { EntryType, RealPath } from "../types.js";

export interface Source {
  path: string;
  inode: number;
  type: EntryType;
  size: number;
}

export interface Existing {
  path: string;
  inode: number;
  type: EntryType;
}

export interface Planned {
  source: Source;
  destination: RealPath;
  previousInode: number | null;
  inPlace: boolean;
}

/**
 * Checks each entry against its destination. In place, a batch ends before an entry
 * that is refused, and before one whose files an earlier one writes, or reads and this
 * one writes: the copies must end as if made one by one, however the caller batches them.
 */
export function planEntries(
  selected: ReadonlyArray<{ readonly source: Source; readonly destination: RealPath }>,
  existing: ReadonlyMap<string, Existing>,
  overwrite: boolean,
): { readonly planned: Planned[]; readonly taken: number } {
  const planned: Planned[] = [];
  const read = new Set<number>();
  const written = new Set<number>();
  for (const [index, entry] of selected.entries()) {
    const found = existing.get(entry.destination);
    if (
      written.has(entry.source.inode) ||
      (overwrite && found !== undefined && (written.has(found.inode) || read.has(found.inode)))
    ) {
      return { planned, taken: index };
    }
    const refused = found === undefined ? null : conflict(entry, found, overwrite);
    if (refused !== null) {
      if (overwrite && index > 0) return { planned, taken: index };
      throw refused;
    }
    if (found?.type === "dir") continue;
    const inPlace = overwrite && found?.type === "file" && entry.source.type === "file";
    if (inPlace) written.add(found.inode);
    read.add(entry.source.inode);
    planned.push({
      source: entry.source,
      destination: entry.destination,
      previousInode: found?.inode ?? null,
      inPlace,
    });
  }
  return { planned, taken: selected.length };
}

/** Why an entry cannot take the place of what is there. */
function conflict(
  { source, destination }: { readonly source: Source; readonly destination: RealPath },
  found: Existing,
  overwrite: boolean,
): Error | null {
  if (found.inode === source.inode) {
    return fsError("EINVAL", "source and destination are the same file", destination);
  }
  if (found.type === "dir") {
    if (source.type === "dir") return null;
    return fsError("EISDIR", "cannot replace a directory", destination);
  }
  if (source.type === "dir") {
    return fsError("EEXIST", "cannot replace a file with a directory", destination);
  }
  // A file and a link, either way round.
  if (overwrite && source.type !== found.type) {
    return fsError("ELOOP", "one side of the copy is a symbolic link", destination);
  }
  return null;
}
