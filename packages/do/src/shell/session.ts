// The persistent working directory.
//
// 60 % of the corpus's command lines carry a `cd X &&` prefix, and none of
// them is a `cd` on its own: the agents are compensating for a directory
// that did not survive the previous call. So the shell owns `cwd` — but a
// Durable Object is evicted whenever it goes idle, which makes a field the
// wrong place for it. It is a row.
//
// Cost: one write per `cd`, and one read per isolate. The value is then
// cached for the isolate's lifetime, which is exactly the lifetime eviction
// invalidates anyway; an exec that does not `cd` pays nothing.

import type { SqlDatabase } from "../db/db.js";
import { type DirectoryIdentity, WorkingDirectory } from "./exec/files/directory.js";

export const DEFAULT_CWD = "/";
/** The `rev` of a session whose row belongs to another holder: no row has it. */
const NO_ROW = 0;

interface SessionRow {
  cwd: string;
  rev: number;
  inode: number | null;
  parent: number | null;
}

interface Stored {
  readonly cwd: string;
  /** The row this was read from or written to. Another holder of the session raises it. */
  readonly rev: number;
  readonly identity: DirectoryIdentity | null;
}

export class ShellSession {
  #stored: Stored | null = null;
  #cwd: string | null = null;

  constructor(
    private readonly db: SqlDatabase,
    private readonly sessionId: string,
    private readonly initialCwd: string = DEFAULT_CWD,
  ) {}

  cwd(): string {
    return this.#load();
  }

  /** Where the next run starts. A session that never did `cd` starts where the text leads. */
  directory(): WorkingDirectory {
    const cwd = this.#load();
    return new WorkingDirectory(cwd, this.#stored?.identity ?? null);
  }

  /** Persist where a run ended, if that is elsewhere, or if its path has come to lead elsewhere. */
  leave(cwd: string, identity: DirectoryIdentity | null, hasStrayed: () => boolean): void {
    if (cwd !== this.#load()) this.#store(cwd, "cwd = excluded.cwd, rev = rev + 1");
    // Another holder may have made the row since. That one is newer, so it stays.
    else if (this.#stored === null && hasStrayed()) this.#store(cwd, null);
    const stored = this.#stored;
    if (stored === null || identity === null) return;
    if (stored.identity?.inode === identity.inode && stored.identity.parent === identity.parent) {
      return;
    }
    this.db.run(
      `INSERT OR REPLACE INTO shell_directories (session_id, rev, inode, parent)
         SELECT session_id, rev, ?, ? FROM shell_sessions WHERE session_id = ? AND rev = ?`,
      identity.inode,
      identity.parent,
      this.sessionId,
      stored.rev,
    );
    this.#stored = { cwd, rev: stored.rev, identity };
  }

  /** Writes the row. `update` is for one that exists; without it that one stays. */
  #store(cwd: string, update: string | null): void {
    const rev = this.db.scalar<number>(
      `INSERT INTO shell_sessions (session_id, cwd, rev) VALUES (?, ?, 1)
         ON CONFLICT(session_id) DO ${update === null ? "NOTHING" : `UPDATE SET ${update}`}
       RETURNING rev`,
      this.sessionId,
      cwd,
    );
    this.#cwd = cwd;
    this.#stored = { cwd, rev: rev ?? NO_ROW, identity: null };
  }

  /** One statement the first time, none after that. */
  #load(): string {
    if (this.#cwd !== null) return this.#cwd;
    const row = this.db.one<SessionRow>(
      `SELECT s.cwd, s.rev, d.inode, d.parent FROM shell_sessions s
         LEFT JOIN shell_directories d ON d.session_id = s.session_id AND d.rev = s.rev
        WHERE s.session_id = ?`,
      this.sessionId,
    );
    if (row !== undefined) {
      const { cwd, rev, inode, parent } = row;
      this.#stored = {
        cwd,
        rev,
        identity: inode === null || parent === null ? null : { inode, parent },
      };
    }
    this.#cwd = row?.cwd ?? this.initialCwd;
    return this.#cwd;
  }

  /** Drop the cache, as an eviction would. Used by tests. */
  forget(): void {
    this.#cwd = null;
    this.#stored = null;
  }
}
