// A Worker that runs one shell script per request in a SQLite Durable Object,
// for the stack witness in tests/shell/stack.test.ts. It answers with the
// run's result, or with the error a run threw, so a RangeError is visible.

import { Database, type DurableObjectStorageLike } from "../../packages/do/src/db/db.js";
import { createFilesystem } from "../../packages/do/src/fs/filesystem.js";
import { createShell } from "../../packages/do/src/shell/index.js";

interface StackContext {
  readonly storage: DurableObjectStorageLike;
}

interface StackEnvironment {
  readonly REPOSITORIES: {
    getByName(name: string): { fetch(request: Request): Promise<Response> };
  };
}

export class ShellStack {
  readonly #db: Database;

  constructor(context: StackContext) {
    this.#db = new Database(context.storage);
  }

  async fetch(request: Request): Promise<Response> {
    const script = await request.text();
    const shell = createShell({ fs: createFilesystem(this.#db, { now: () => 0 }), cwd: "/" });
    try {
      const run = await shell.run(script);
      return Response.json({ stdout: run.stdout, stderr: run.stderr, exitCode: run.exitCode });
    } catch (error) {
      return Response.json({ thrown: String(error) });
    }
  }
}

export default {
  fetch(request: Request, env: StackEnvironment): Promise<Response> {
    return env.REPOSITORIES.getByName("stack").fetch(request);
  },
};
