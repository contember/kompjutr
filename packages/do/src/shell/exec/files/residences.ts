// The directories the shells of one run are in, and which of their paths may be outdated.

import { basename } from "../../../fs/path.js";
import type { DirectoryLocation } from "../../../fs/types.js";

type Lookup = (inode: number, near: string) => DirectoryLocation | null;

interface Residence {
  /** The last known path. Its last name is always current: only a rename of its own changes it. */
  path: string;
  parent: number;
  state: "current" | "outdated" | "removed";
}

export class Residences {
  readonly #known = new Map<number, Residence>();

  enter({ inode, path, parent }: DirectoryLocation): void {
    this.#known.set(inode, { path, parent, state: "current" });
  }

  /** The path of a directory entered before, or null when it was removed. */
  path(inode: number, lookup: Lookup): string | null {
    const known = this.#known.get(inode);
    if (known === undefined || known.state === "removed") return null;
    if (known.state === "outdated") refresh(inode, known, lookup);
    return known.state === "current" ? known.path : null;
  }

  /** The directory it is in, or was in when it was removed. */
  parent(inode: number): number | null {
    return this.#known.get(inode)?.parent ?? null;
  }

  /** Directories with a name of `paths` in their path may be gone, or elsewhere. */
  changed(paths: readonly string[]): void {
    const names = new Set(paths.map(basename));
    for (const known of this.#known.values()) {
      if (known.state === "current" && known.path.split("/").some((name) => names.has(name))) {
        known.state = "outdated";
      }
    }
  }

  /** One that moved itself has another parent, which a removal later on would hide. */
  renamed(from: string, to: string, lookup: Lookup): void {
    this.changed([from, to]);
    for (const [inode, known] of this.#known) {
      if (known.state !== "removed" && basename(known.path) === basename(from)) {
        refresh(inode, known, lookup);
      }
    }
  }

  /** After changes nobody listed. */
  changedAnywhere(): void {
    for (const known of this.#known.values()) {
      if (known.state === "current") known.state = "outdated";
    }
  }
}

function refresh(inode: number, known: Residence, lookup: Lookup): void {
  const found = lookup(inode, known.path);
  if (found === null) {
    known.state = "removed";
    return;
  }
  known.path = found.path;
  known.parent = found.parent;
  known.state = "current";
}
