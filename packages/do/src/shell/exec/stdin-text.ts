// What a stage reads when a redirection names its input.

import type { Stat } from "../../fs/types.js";
import type { ByteStream } from "./bytes.js";
import type { BoundedFs } from "./context.js";

const ENCODER = new TextEncoder();

/**
 * `target` is called at the first pull, so the size read is the size at that moment.
 * With `follow`, the end is the file's current end, as a shared descriptor reads to
 * EOF: at the end it stats again, and when nothing was added it yields an empty
 * chunk, one reader's EOF, and resumes from there for the next reader.
 */
export function* readWholeFile(
  fs: BoundedFs,
  path: string,
  target: () => Stat | null = () => fs.statTarget(path),
  follow = false,
): ByteStream {
  let stat = target();
  if (stat === null || stat.type !== "file") {
    // Preserve the stable filesystem error shape from the read surface.
    yield fs.readFile(path);
    return;
  }
  let offset = 0;
  for (;;) {
    while (offset < stat.size) {
      if (fs.retained.available === 0) fs.retained.retain(1, "stdin redirect");
      const length = Math.min(
        fs.readBudget,
        Math.max(1, Math.floor(fs.retained.available / 2)),
        stat.size - offset,
      );
      const release = fs.retained.retain(length, "stdin redirect");
      try {
        yield fs.readRange(path, offset, length);
      } finally {
        release();
      }
      offset += length;
    }
    if (!follow) return;
    const current = target();
    if (current !== null && current.type === "file" && current.size > offset) {
      stat = current;
      continue;
    }
    yield new Uint8Array(0);
  }
}

/** A here-document or here-string body, reserved against the retained budget while live. */
export function* readText(fs: BoundedFs, text: string): ByteStream {
  const bytes = ENCODER.encode(text);
  const release = fs.retained.retain(bytes.length, "here-document");
  try {
    if (bytes.length > 0) yield bytes;
  } finally {
    release();
  }
}
