// Most tests spawn git with `...process.env`; this reaches all of them.
import { afterEach } from "vitest";
import { NO_AUTO_MAINTENANCE } from "./git.js";

Object.assign(process.env, NO_AUTO_MAINTENANCE);

// The worker reads its RPC replies between turns of the event loop. Synchronous tests never
// end a turn, so a file of them over 60 s failed with every test passed.
afterEach(() => new Promise<void>((resolve) => setImmediate(resolve)));
