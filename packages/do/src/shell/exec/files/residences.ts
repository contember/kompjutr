// The directories the shells of one run are in, and which of their paths may be outdated.

import { basename } from "../../../fs/path.js";
import type { DirectoryLocation } from "../../../fs/types.js";

type Lookup = (inode: number, near: string) => DirectoryLocation | null;

/** One directory at one place: a mounted view may show the same one at several. */
export interface Residence {
  readonly inode: number;
  /** The last known path. Its last name is always current: only a rename of its own changes it. */
  path: string;
  /** The directory it is in, or was in when it was removed. */
  parent: number;
  state: "current" | "outdated" | "removed";
}

export class Residences {
  readonly #known = new Set<Residence>();
  readonly #latest = new Map<string, Residence>();

  enter({ inode, path, parent }: DirectoryLocation): Residence {
    const key = `${inode} ${path}`;
    const latest = this.#latest.get(key);
    if (latest?.state === "current" && latest.path === path) return latest;
    const entered: Residence = { inode, path, parent, state: "current" };
    this.#known.add(entered);
    this.#latest.set(key, entered);
    return entered;
  }

  /** Where it is now, or null when it was removed. */
  path(known: Residence, lookup: Lookup): string | null {
    if (known.state === "outdated") refresh(known, lookup);
    return known.state === "current" ? known.path : null;
  }

  /** Directories with a name of `paths` in their path may be gone, or elsewhere. */
  changed(paths: readonly string[]): void {
    const names = new Set(paths.map(basename));
    for (const known of this.#known) {
      if (known.state === "current" && known.path.split("/").some((name) => names.has(name))) {
        known.state = "outdated";
      }
    }
  }

  /** One that moved itself has another parent, which a removal later on would hide. */
  renamed(from: string, to: string, lookup: Lookup): void {
    this.changed([from, to]);
    for (const known of this.#known) {
      if (known.state !== "removed" && basename(known.path) === basename(from)) {
        refresh(known, lookup);
      }
    }
  }

  /** After changes nobody listed. */
  changedAnywhere(): void {
    for (const known of this.#known) {
      if (known.state === "current") known.state = "outdated";
    }
  }
}

function refresh(known: Residence, lookup: Lookup): void {
  const found = lookup(known.inode, known.path);
  if (found === null) {
    known.state = "removed";
    return;
  }
  known.path = found.path;
  known.parent = found.parent;
  known.state = "current";
}
