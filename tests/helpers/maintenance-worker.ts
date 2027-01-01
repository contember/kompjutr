// Miniflare entry for the maintenance scenario; bundled by the test.

import type { DurableObjectStorageLike } from "../../packages/do/src/db/db.js";
import { runMaintenanceScenario } from "./maintenance-scenario.js";

interface Environment {
  readonly REPOSITORIES: {
    getByName(name: string): { fetch(request: Request): Promise<Response> };
  };
}

export class MaintenanceProbe {
  readonly #storage: DurableObjectStorageLike;

  constructor(context: { readonly storage: DurableObjectStorageLike }) {
    this.#storage = context.storage;
  }

  async fetch(): Promise<Response> {
    try {
      return Response.json(await runMaintenanceScenario(this.#storage));
    } catch (error) {
      return Response.json({ thrown: String(error) });
    }
  }
}

export default {
  fetch(request: Request, env: Environment): Promise<Response> {
    return env.REPOSITORIES.getByName("maintenance").fetch(request);
  },
};
