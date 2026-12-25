// Real paths out of errors: a caller never learns where a mount's source lives.

import { inSource, type Mount, virtualOf } from "./mounts.js";

/** Run store work and rewrite the real paths its errors quote into virtual ones. */
export function translating<T>(mounts: readonly Mount[], work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof Error) rewriteError(error, mounts);
    throw error;
  }
}

function toVirtual(mounts: readonly Mount[], path: string): string {
  let best: Mount | undefined;
  for (const mount of mounts) {
    if (!inSource(mount, path)) continue;
    if (best === undefined || mount.base.length > best.base.length) best = mount;
  }
  return best === undefined ? path : virtualOf(best, path);
}

function rewriteError(error: Error, mounts: readonly Mount[]): void {
  const quoted = (message: string): string =>
    message.replace(/'(\/[^']*)'/g, (_match, path: string) => `'${toVirtual(mounts, path)}'`);
  if (!("path" in error) || typeof error.path !== "string") {
    error.message = quoted(error.message);
    return;
  }
  // Replaced as a whole: a path may hold the apostrophe that would end it.
  const shown = toVirtual(mounts, error.path);
  error.message = error.message.split(`'${error.path}'`).map(quoted).join(`'${shown}'`);
  error.path = shown;
}
