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
