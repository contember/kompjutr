import { hasErrorCode } from "../../common/errors.js";
import type { SharedRepoStore } from "../../store/index.js";

/** Tells a repository removed under a request from an object missing in a live one. */
export function isRepositoryGone(store: SharedRepoStore): boolean {
  try {
    store.defaultBranch();
    return false;
  } catch (error) {
    return hasErrorCode(error, "ENOTFOUND");
  }
}

export interface ServerRuntime {
  readonly now: () => number;
  readonly yieldNow: () => Promise<void>;
  readonly signal: AbortSignal;
}

export interface GitServerOptions {
  /** Maximum raw incoming pack bytes the deployment is prepared to store. */
  readonly maxPackBytes: number;
  readonly receivePack?: boolean;
  readonly now?: () => number;
  readonly yieldNow?: () => Promise<void>;
  /** Told of a failure of the server itself: one answered with 500, or a response cut short. */
  readonly onError?: (error: unknown, request: Request) => void;
}
