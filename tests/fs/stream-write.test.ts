import { describe, expect, it } from "vitest";
import { readBlob, type SqlDatabase } from "../../packages/do/src/db/db.js";
import { createFilesystem } from "../../packages/do/src/fs/filesystem.js";
import { CHUNK_SIZE } from "../../packages/do/src/fs/schema.js";
import { TestDatabase } from "../helpers/db.js";

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

function open() {
  const db = new TestDatabase();
  const fs = createFilesystem(db, { now: () => 2_000 });
  return { db, fs };
}

class LateChunkFailureDatabase implements SqlDatabase {
  chunkWrites = 0;

  constructor(
    private readonly inner: SqlDatabase,
    private readonly failAt: number,
  ) {}

  run(query: string, ...bindings: unknown[]): void {
    this.inner.run(query, ...bindings);
  }

  all<Row extends object>(query: string, ...bindings: unknown[]): Row[] {
    return this.inner.all<Row>(query, ...bindings);
  }

  one<Row extends object>(query: string, ...bindings: unknown[]): Row | undefined {
    return this.inner.one<Row>(query, ...bindings);
  }

  scalar<T>(query: string, ...bindings: unknown[]): T | undefined {
    if (query.includes("INSERT INTO fs_chunks")) {
      this.chunkWrites++;
      if (this.chunkWrites === this.failAt) throw new Error("injected late chunk failure");
    }
    return this.inner.scalar<T>(query, ...bindings);
  }

  iterate(query: string, ...bindings: unknown[]): Iterable<Record<string, unknown>> {
    return this.inner.iterate(query, ...bindings);
  }

  transactionSync<T>(closure: () => T): T {
    return this.inner.transactionSync(closure);
  }
}

describe("Filesystem.writeFileStream", () => {
  it("commits exact content above the former 96 MiB cumulative limit", () => {
    const { db, fs } = open();
    const size = 96 * 1024 * 1024 + 1;
    const source = new Uint8Array(2 * 1024 * 1024).fill(0x5a);
    const chunks = (function* (): Generator<Uint8Array, void, undefined> {
      let remaining = size;
      while (remaining > 0) {
        const length = Math.min(source.length, remaining);
        yield source.subarray(0, length);
        remaining -= length;
      }
    })();

    fs.writeFileStream("/large", chunks);

    let total = 0;
    let index = 0;
    for (const row of db.iterate(
      `SELECT chunk.idx, chunk.bytes
         FROM fs_paths path JOIN fs_chunks chunk ON chunk.inode = path.inode
        WHERE path.path = '/large' ORDER BY chunk.idx`,
    )) {
      expect(row.idx).toBe(index);
      const bytes = readBlob(row.bytes);
      expect(bytes.length).toBe(Math.min(CHUNK_SIZE, size - total));
      expect(bytes.every((byte) => byte === 0x5a)).toBe(true);
      total += bytes.length;
      index++;
    }
    expect(total).toBe(size);
    expect(fs.stat("/large")).toMatchObject({ size });
  });

  it("writes arbitrary chunk boundaries and appends without reading old content", () => {
    const { fs } = open();
    const first = new Uint8Array(CHUNK_SIZE - 1).fill(1);
    const second = new Uint8Array(CHUNK_SIZE + 3).fill(2);

    fs.writeFileStream("/file", [first, second]);
    fs.writeFileStream("/file", [new Uint8Array([3, 4])], { append: true });

    const bytes = fs.readFile("/file");
    expect(bytes.length).toBe(first.length + second.length + 2);
    expect(bytes.slice(-4)).toEqual(new Uint8Array([2, 2, 3, 4]));
  });

  it("commits the former 901st content statement exactly", () => {
    const { fs } = open();
    const chunks = Array.from({ length: 901 }, (_, index) => new Uint8Array([index % 251]));

    fs.writeFileStream("/file", chunks);

    expect(fs.readFile("/file")).toEqual(Uint8Array.from(chunks, (chunk) => chunk[0] ?? 0));
  });

  it("stores a list of short chunks in blocks, across a chunk boundary", () => {
    const { db, fs } = open();
    const lines = Array.from({ length: 40_000 }, (_, line) => ENCODER.encode(`line ${line}\n`));
    const text = lines.map((line) => DECODER.decode(line)).join("");
    db.storage.histogram = new Map();
    const chunkWrites = (): number => {
      let writes = 0;
      for (const [query, count] of db.storage.histogram ?? []) {
        if (/^(?:INSERT INTO|UPDATE) fs_chunks/.test(query)) writes += count;
      }
      db.storage.histogram?.clear();
      return writes;
    };

    const inode = fs.writeFileStream("/file", lines);
    expect(DECODER.decode(fs.readFile("/file"))).toBe(text);
    expect(chunkWrites()).toBe(1);

    fs.writeFileStream("/file", lines, { append: true });
    fs.writeFileStream("/file", [new Uint8Array(0), ...lines], { append: true, inode });
    expect(DECODER.decode(fs.readFile("/file"))).toBe(text.repeat(3));
    expect(3 * text.length).toBeGreaterThan(2 * CHUNK_SIZE);
    // Each append fills the last chunk, then starts a new one.
    expect(chunkWrites()).toBe(4);
  });

  it("refuses a list with something else than bytes, and keeps the file", () => {
    const { fs } = open();
    fs.writeFile("/file", ENCODER.encode("old"));
    const before = fs.rev();
    const chunks: Uint8Array[] = JSON.parse('["text"]');

    expect(() => fs.writeFileStream("/file", [ENCODER.encode("new"), ...chunks])).toThrowError(
      expect.objectContaining({ code: "EINVAL" }),
    );
    expect(DECODER.decode(fs.readFile("/file"))).toBe("old");
    expect(fs.rev()).toBe(before);
  });

  it("stores nothing of a list written to an opened file that is gone", () => {
    const { db, fs } = open();
    const inode = fs.writeFileStream("/file", [ENCODER.encode("one")]);
    fs.unlink("/file");
    const before = fs.rev();

    const lines = ["two\n", "three\n"].map((line) => ENCODER.encode(line));
    expect(fs.writeFileStream("/file", lines, { append: true, inode })).toBe(inode);

    expect(fs.exists("/file")).toBe(false);
    expect(fs.rev()).toBe(before);
    expect(db.scalar("SELECT count(*) FROM fs_chunks WHERE inode = ?", inode)).toBe(0);
  });

  it("overwrites through a hardlink and clears content identity", () => {
    const { fs } = open();
    fs.writeFiles([
      { path: "/file", bytes: ENCODER.encode("old"), contentId: new Uint8Array([1]) },
    ]);
    fs.link("/file", "/alias");

    fs.writeFileStream("/alias", [ENCODER.encode("new")]);

    expect(DECODER.decode(fs.readFile("/file"))).toBe("new");
    expect(fs.stat("/file")?.contentId).toBeNull();
    expect(fs.stat("/file")?.nlink).toBe(2);
  });

  it("shows a producer that reads the target the file already truncated", () => {
    const { fs } = open();
    fs.writeFiles([
      { path: "/file", bytes: ENCODER.encode("old content"), contentId: new Uint8Array([1]) },
    ]);
    const seen: unknown[] = [];
    const chunks = (function* (): Generator<Uint8Array, void, undefined> {
      const stat = fs.stat("/file");
      seen.push(stat?.size, stat?.contentId);
      yield fs.readFile("/file");
      yield ENCODER.encode("new");
    })();

    fs.writeFileStream("/file", chunks);

    expect(seen).toEqual([0, null]);
    expect(DECODER.decode(fs.readFile("/file"))).toBe("new");
  });

  it("writes to a file by its inode, under whatever name it has", () => {
    const { db, fs } = open();
    const inode = fs.writeFileStream("/file", [ENCODER.encode("one")]);
    expect(fs.stat("/file")?.ino).toBe(inode);
    fs.rename("/file", "/moved");
    fs.writeFile("/file", ENCODER.encode("another"));

    expect(fs.writeFileStream("/file", [ENCODER.encode("two")], { append: true, inode })).toBe(
      inode,
    );
    expect(DECODER.decode(fs.readFile("/moved"))).toBe("onetwo");
    fs.writeFileStream("/file", [ENCODER.encode("three")], { inode });
    expect(DECODER.decode(fs.readFile("/moved"))).toBe("three");

    fs.unlink("/moved");
    const before = fs.rev();
    let pulled = 0;
    const chunks = (function* (): Generator<Uint8Array, void, undefined> {
      for (; pulled < 3; pulled++) yield ENCODER.encode("gone");
    })();
    fs.writeFileStream("/file", chunks, { append: true, inode });
    expect(pulled).toBe(3);
    expect(fs.rev()).toBe(before);
    expect(DECODER.decode(fs.readFile("/file"))).toBe("another");
    expect(db.scalar("SELECT count(*) FROM fs_chunks WHERE inode = ?", inode)).toBe(0);
  });

  it("goes on from the end when the source writes the file itself", () => {
    const { db, fs } = open();
    const second = createFilesystem(db);
    fs.writeFiles([
      { path: "/log", bytes: ENCODER.encode("old") },
      { path: "/src", bytes: ENCODER.encode("longer") },
    ]);
    const inode = fs.stat("/log")?.ino;
    const during = (change: () => void) =>
      (function* (): Generator<Uint8Array, void, undefined> {
        yield ENCODER.encode("1");
        change();
        yield ENCODER.encode("2");
        change();
      })();
    const copy = (): void => {
      second.copyFiles([{ source: "/src", destination: "/log" }], { inPlace: true });
    };
    fs.writeFileStream("/log", during(copy), { append: true, inode });
    expect(DECODER.decode(fs.readFile("/log"))).toBe("longer");
    fs.writeFileStream(
      "/log",
      during(() => second.touchFiles(["/src"])),
      { append: true, inode },
    );
    expect(DECODER.decode(fs.readFile("/log"))).toBe("longer12");
  });

  it("leaves nothing behind when the source removes or renames the file", () => {
    const { db, fs } = open();
    fs.mkdir("/a");
    const inode = fs.writeFileStream("/a/file", [ENCODER.encode("one")]);
    const moving = (function* (): Generator<Uint8Array, void, undefined> {
      yield ENCODER.encode("two");
      fs.rename("/a", "/b");
      yield ENCODER.encode("three");
    })();
    const before = fs.rev();
    fs.writeFileStream("/a/file", moving, { append: true, inode });
    expect(DECODER.decode(fs.readFile("/b/file"))).toBe("onetwothree");
    // One revision for the rename, the later one for the write.
    expect(fs.subtreeRev(fs.realpath("/b"))).toBe(before + 2);

    const removing = (function* (): Generator<Uint8Array, void, undefined> {
      yield new Uint8Array(CHUNK_SIZE);
      createFilesystem(db).unlink("/b/file");
      yield new Uint8Array(CHUNK_SIZE);
    })();
    fs.writeFileStream("/b/file", removing, { inode });
    expect(fs.exists("/b/file")).toBe(false);
    expect(db.scalar("SELECT count(*) FROM fs_chunks WHERE inode = ?", inode)).toBe(0);
  });

  it("rolls back an overwrite when the source throws after the former 96 MiB limit", () => {
    const { fs } = open();
    fs.writeFile("/file", ENCODER.encode("old"));
    const before = fs.rev();
    const failing = (function* (): Generator<Uint8Array, void, undefined> {
      const chunk = new Uint8Array(1024 * 1024).fill(0x7a);
      for (let index = 0; index < 97; index++) yield chunk;
      throw new Error("upstream failed");
    })();

    expect(() => fs.writeFileStream("/file", failing)).toThrow("upstream failed");

    expect(DECODER.decode(fs.readFile("/file"))).toBe("old");
    expect(fs.rev()).toBe(before);
  });

  it("rolls back a late SQL failure after writing beyond the former 96 MiB limit", () => {
    const inner = new TestDatabase();
    const seeded = createFilesystem(inner, { now: () => 2_000 });
    seeded.writeFile("/file", ENCODER.encode("old"));
    const before = seeded.rev();
    const db = new LateChunkFailureDatabase(inner, 194);
    const fs = createFilesystem(db, { now: () => 3_000 });
    const chunk = new Uint8Array(1024 * 1024).fill(0x6b);
    const chunks = (function* (): Generator<Uint8Array, void, undefined> {
      for (let index = 0; index < 97; index++) yield chunk;
    })();

    expect(() => fs.writeFileStream("/file", chunks)).toThrow("injected late chunk failure");

    expect(db.chunkWrites).toBe(194);
    expect(DECODER.decode(seeded.readFile("/file"))).toBe("old");
    expect(seeded.rev()).toBe(before);
  });

  it("does not leave a new path after a failed stream", () => {
    const { fs } = open();
    const failing = (function* (): Generator<Uint8Array, void, undefined> {
      yield ENCODER.encode("partial");
      throw new Error("upstream failed");
    })();

    expect(() => fs.writeFileStream("/new", failing)).toThrow("upstream failed");
    expect(fs.stat("/new")).toBeNull();
  });
});
