import { describe, expect, it } from "vitest";
import { createFilesystem } from "../../packages/do/src/fs/filesystem.js";
import type { Filesystem } from "../../packages/do/src/fs/types.js";
import type { ByteStream } from "../../packages/do/src/shell/exec/bytes.js";
import {
  type Command,
  type RetainedBudget,
  result,
} from "../../packages/do/src/shell/exec/context.js";
import { createShell } from "../../packages/do/src/shell/index.js";
import { TestDatabase } from "../helpers/db.js";

const MIB = 1024 * 1024;
const FORMER_REDIRECT_BYTES_MAX = 96 * MIB;
const STREAM_BYTES = FORMER_REDIRECT_BYTES_MAX + 1;
const CHUNK = new Uint8Array(MIB).fill(0x5a);
interface Published {
  readonly path: string;
  readonly append: boolean;
  readonly size: number;
  readonly fullChunks: number;
  readonly finalByte: number;
}
const INODE = 7;
interface StreamSink {
  readonly fs: Filesystem;
  readonly state: {
    calls: number;
    published: Published;
  };
}
function streamSink(failAfterDrain = false): StreamSink {
  const base = createFilesystem(new TestDatabase());
  base.mkdir("/repo");
  const state = {
    calls: 0,
    published: { path: "/repo/target", append: false, size: 3, fullChunks: 0, finalByte: 0 },
  };
  const fs: Filesystem = {
    ...base,
    writeFileStream(path, chunks, options): number {
      state.calls++;
      let size = 0;
      let fullChunks = 0;
      let finalByte = -1;
      for (const chunk of chunks) {
        size += chunk.length;
        if (chunk === CHUNK) fullChunks++;
        else if (chunk.length === 1) finalByte = chunk[0] ?? -1;
        else throw new Error("redirect yielded an unexpected chunk shape");
      }
      // The shell opens the target before the command, which adds nothing to it.
      if (size === 0 && options?.append === true) {
        state.calls--;
        return INODE;
      }
      if (failAfterDrain) {
        throw Object.assign(new Error("injected late filesystem failure"), { code: "EIO" });
      }
      state.published = {
        path,
        append: options?.append === true,
        size,
        fullChunks,
        finalByte,
      };
      return INODE;
    },
  };
  return { fs, state };
}
function producer(failAfterLimit: boolean, observe: (retained: RetainedBudget) => void): Command {
  return (context) => {
    observe(context.fs.retained);
    if (context.output.maxStdoutBytes < STREAM_BYTES) {
      throw new Error("redirect preflight refused the streamed total");
    }
    const stdout = (function* (): ByteStream {
      for (let index = 0; index < 96; index++) {
        const release = context.fs.retained.retain(CHUNK.length, "redirect pipeline chunk");
        try {
          yield CHUNK;
        } finally {
          release();
        }
      }
      const release = context.fs.retained.retain(1, "redirect pipeline chunk");
      try {
        yield CHUNK.subarray(0, 1);
      } finally {
        release();
      }
      if (failAfterLimit) throw new Error("injected late source failure");
    })();
    return result(stdout);
  };
}
function shellFor(sink: StreamSink, command: Command) {
  return createShell({
    fs: sink.fs,
    cwd: "/repo",
    commands: new Map([["produce", command]]),
    limits: {
      maxOutputBytes: 100,
      maxOperations: 10,
      readBudget: MIB,
      maxRetainedBytes: 128 * MIB,
    },
  });
}
describe("streamed shell redirects", () => {
  it("passes an exact total above the former 96 MiB limit to BoundedFs", async () => {
    const sink = streamSink();
    let retained: RetainedBudget | undefined;
    const shell = shellFor(
      sink,
      producer(false, (owner) => {
        retained = owner;
      }),
    );
    const run = await shell.run("produce > target");
    expect(run).toMatchObject({ exitCode: 0, stdout: "", operations: 3 });
    expect(sink.state.calls).toBe(1);
    expect(sink.state.published).toEqual({
      path: "/repo/target",
      append: false,
      size: STREAM_BYTES,
      fullChunks: 96,
      finalByte: 0x5a,
    });
    expect(run.peakRetainedBytes).toBe(MIB);
    expect(retained?.available).toBe(retained?.max);
  });
  it("leaves the target atomic and releases shell ownership after a late source failure", async () => {
    const sink = streamSink();
    let retained: RetainedBudget | undefined;
    const shell = shellFor(
      sink,
      producer(true, (owner) => {
        retained = owner;
      }),
    );
    await expect(shell.run("produce > target")).rejects.toThrow("injected late source failure");
    expect(sink.state.calls).toBe(1);
    expect(sink.state.published.size).toBe(3);
    expect(retained?.available).toBe(retained?.max);
  });
  it("leaves the target atomic and releases shell ownership after a late filesystem failure", async () => {
    const sink = streamSink(true);
    let retained: RetainedBudget | undefined;
    const shell = shellFor(
      sink,
      producer(false, (owner) => {
        retained = owner;
      }),
    );
    const run = await shell.run("produce > target");
    expect(run).toMatchObject({ exitCode: 1, stdout: "", operations: 3 });
    expect(run.stderr).toContain("injected late filesystem failure");
    expect(sink.state.calls).toBe(1);
    expect(sink.state.published.size).toBe(3);
    expect(retained?.available).toBe(retained?.max);
  });

  it("awaits an async source before one atomic redirect publication", async () => {
    const base = createFilesystem(new TestDatabase());
    base.mkdir("/repo");
    const delayed: Command = () =>
      result(
        (async function* (): ByteStream {
          await Promise.resolve();
          yield new TextEncoder().encode("first");
          await Promise.resolve();
          yield new TextEncoder().encode("second");
        })(),
      );
    const shell = createShell({
      fs: base,
      cwd: "/repo",
      commands: new Map([["delayed", delayed]]),
    });

    expect(await shell.run("delayed > target")).toMatchObject({ exitCode: 0, operations: 3 });
    expect(new TextDecoder().decode(base.readFile("/repo/target"))).toBe("firstsecond");
  });

  it("closes a source whose opened target stops reading at the first chunk", async () => {
    const base = createFilesystem(new TestDatabase());
    base.mkdir("/repo");
    const fs: Filesystem = {
      ...base,
      writeFileStream(_path, chunks): number {
        for (const _chunk of chunks) break;
        return INODE;
      },
    };
    let retained: RetainedBudget | undefined;
    const produce = producer(false, (owner) => {
      retained = owner;
    });
    const shell = createShell({
      fs,
      cwd: "/repo",
      commands: new Map([["produce", produce]]),
      limits: {
        maxOutputBytes: 100,
        maxOperations: 10,
        readBudget: MIB,
        maxRetainedBytes: 4 * MIB,
      },
    });
    // The word that names the target makes the shell open it before the command.
    expect(await shell.run("produce target > target")).toMatchObject({ exitCode: 0 });
    expect(retained?.available).toBe(retained?.max);
  });

  it.each(["echo", "printf"])("opens the target before a consumer's own %s", async (name) => {
    const fs = createFilesystem(new TestDatabase());
    fs.mkdir("/repo");
    let started = false;
    const command: Command = () => {
      started = true;
      return result((function* (): ByteStream {})());
    };
    const commands = new Map([[name, command]]);
    const shell = createShell({ fs, cwd: "/repo", commands });
    commands.clear();
    expect(await shell.run(`${name} hi > missing/x`)).toMatchObject({ exitCode: 1 });
    expect(started).toBe(false);
  });

  // The clock of the parity helper stands still, so this one is not compared there.
  it("does not make an existing target newer before the command", async () => {
    let now = 0;
    const fs = createFilesystem(new TestDatabase(), { now: () => now++ });
    const bytes = new TextEncoder().encode("old\n");
    fs.writeFiles(["/repo/log", "/repo/mark"].map((path) => ({ path, bytes })));
    const shell = createShell({ fs, cwd: "/repo" });
    await shell.run("find . -type f -newer mark -print -delete >> log");
    expect(new TextDecoder().decode(fs.readFile("/repo/log"))).toBe("old\n");
  });
});
