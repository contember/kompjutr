import type { SqlDatabase } from "../../../packages/do/src/db/db.js";

export declare function initializeShellSchema(db: SqlDatabase): void;
export declare class ShellSession {
  constructor(db: SqlDatabase, sessionId: string, initialCwd?: string);
  cwd(): string;
  setCwd(path: string): void;
}
