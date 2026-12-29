// `tee`: copies its input to stdout and to each file. Every file is created or
// truncated before input is read, as tee opens them first, and each publishes
// once when input ends. Bytes are held against the retained budget until
// then. A consumer that stops early does not shorten the files: the rest of
// the input is still read into them. Each name writes at its own offset, so two
// names of one file leave the text there once; with `-a` each adds it.

import { type ByteStream, isAsyncByteStream } from "../exec/bytes.js";
import type { Command } from "../exec/context.js";
import { strerror } from "../exec/errno.js";
import { resolveOutput } from "../exec/files/directory.js";
import { isFilesystemError } from "../exec/redirections.js";
import { parseFlags } from "./flags.js";

interface Target {
  readonly operand: string;
  readonly path: string;
  readonly inode: number;
  /** Another operand names the same file, which then takes the text by its inode. */
  shared: boolean;
}

export const tee: Command = (context) => {
  const parsed = parseFlags(context.argv, {
    boolean: new Set(["-a", "--append"]),
    valued: new Set(),
  });
  const append = parsed.flags.length > 0;

  let status = 0;
  const attempt = (operand: string, act: () => void): void => {
    try {
      act();
    } catch (error) {
      if (!isFilesystemError(error)) throw error;
      context.warn(`${operand}: ${strerror(error)}`);
      status = 1;
    }
  };
  const targets: Target[] = [];
  for (const operand of parsed.operands) {
    attempt(operand, () => {
      const path = resolveOutput(context, operand);
      const inode = context.fs.writeFileStream(path, [], { append });
      const same = append ? undefined : targets.find((target) => target.inode === inode);
      if (same === undefined) targets.push({ operand, path, inode, shared: false });
      else same.shared = true;
    });
  }
  const publish = ({ operand, path, inode, shared }: Target, held: readonly Uint8Array[]): void =>
    attempt(operand, () => {
      // One of the names may be gone by now; the file is still there under the other.
      if (shared) context.fs.writeFileStream(path, held, { append: true, inode });
      else context.fs.writeFileStream(resolveOutput(context, operand), held, { append: true });
    });

  const input = context.stdin;
  const stream = (async function* (): ByteStream {
    if (input === null) return;
    const source = isAsyncByteStream(input) ? input : toAsync(input);
    const held: Uint8Array[] = [];
    const releases: Array<() => void> = [];
    let finished = false;
    try {
      for (;;) {
        const next = await source.next();
        if (next.done === true) break;
        releases.push(context.fs.retained.retain(next.value.length, "tee file bytes"));
        held.push(next.value.slice());
        yield next.value;
      }
      finished = true;
    } finally {
      try {
        if (!finished) {
          for (let next = await source.next(); next.done !== true; next = await source.next()) {
            releases.push(context.fs.retained.retain(next.value.length, "tee file bytes"));
            held.push(next.value.slice());
          }
        }
        for (const target of targets) publish(target, held);
      } finally {
        for (const release of releases) release();
      }
    }
  })();
  return { stdout: stream, status: () => status, truncated: () => false };
};

async function* toAsync(stream: Iterator<Uint8Array, void, undefined>): ByteStream {
  for (let next = stream.next(); next.done !== true; next = stream.next()) yield next.value;
}
