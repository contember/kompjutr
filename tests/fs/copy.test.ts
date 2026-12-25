import { describe, expect, it } from "vitest";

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

describe("Filesystem.copyFiles", () => {
  it("copies files and symlinks without bringing content through JavaScript", () => {
    const { db, fs } = open();
    const contentId = new Uint8Array([1, 2, 3]);
    fs.writeFiles([
      {
        path: "/source/file",
        bytes: ENCODER.encode("content"),
        mode: 0o751,
        mtime: 1_234,
        contentId,
      },
      { path: "/source/link", target: "file" },
    ]);
    db.storage.histogram = new Map();

    const batch = fs.copyFiles([
      { source: "/source/file", destination: "/copy/file" },
      { source: "/source/link", destination: "/copy/link" },
    ]);

    expect(batch).toEqual({ copied: 2, remaining: [] });
    expect(DECODER.decode(fs.readFile("/copy/file"))).toBe("content");
    expect(fs.stat("/copy/file")).toMatchObject({
      type: "file",
      mode: 0o100751,
      mtime: 1_234,
    });
    expect(fs.stat("/copy/file")?.contentId).toEqual(contentId);
    expect(fs.stat("/copy/link")).toMatchObject({ type: "symlink", target: "file" });
    expect(
      [...db.storage.histogram.keys()].some((query) => query.startsWith("SELECT chunks.bytes")),
    ).toBe(false);
  });

  it("returns a deferred suffix at the byte budget", () => {
    const { fs } = open();
    fs.writeFiles([
      { path: "/a", bytes: new Uint8Array(4) },
      { path: "/b", bytes: new Uint8Array(4) },
      { path: "/c", bytes: new Uint8Array(4) },
    ]);
    const entries = [
      { source: "/a", destination: "/out/a" },
      { source: "/b", destination: "/out/b" },
      { source: "/c", destination: "/out/c" },
    ];
    const before = fs.rev();

    const first = fs.copyFiles(entries, { budget: 6 });
    const second = fs.copyFiles(first.remaining, { budget: 6 });
    const third = fs.copyFiles(second.remaining, { budget: 6 });

    expect([first.copied, second.copied, third.copied]).toEqual([1, 1, 1]);
    expect(third.remaining).toEqual([]);
    expect(fs.rev()).toBe(before + 3);
  });

  it("makes hard-linked source names independent at the destination", () => {
    const { fs } = open();
    fs.writeFile("/source", ENCODER.encode("original"));
    fs.link("/source", "/source-link");

    fs.copyFiles([
      { source: "/source", destination: "/a" },
      { source: "/source-link", destination: "/b" },
    ]);
    fs.writeFile("/a", ENCODER.encode("changed"));

    expect(fs.stat("/a")?.ino).not.toBe(fs.stat("/b")?.ino);
    expect(DECODER.decode(fs.readFile("/b"))).toBe("original");
    expect(DECODER.decode(fs.readFile("/source"))).toBe("original");
  });

  it("atomically replaces a destination and leaves source storage intact", () => {
    const { fs } = open();
    fs.writeFiles([
      { path: "/source", bytes: new Uint8Array(CHUNK_SIZE + 3).fill(7) },
      { path: "/destination", bytes: new Uint8Array(CHUNK_SIZE * 2).fill(9) },
    ]);
    const before = fs.rev();

    fs.copyFiles([{ source: "/source", destination: "/destination" }]);

    expect(fs.rev()).toBe(before + 1);
    expect(fs.readFile("/destination")).toEqual(fs.readFile("/source"));
  });

  it("writes into an existing file in place", () => {
    const { fs } = open();
    fs.writeFiles([
      { path: "/new", bytes: new Uint8Array(CHUNK_SIZE + 3).fill(7), mode: 0o755 },
      { path: "/a", bytes: new Uint8Array(CHUNK_SIZE * 2).fill(9), mode: 0o600 },
    ]);
    fs.link("/a", "/a-link");
    const inode = fs.stat("/a")?.ino;

    fs.copyFiles([{ source: "/new", destination: "/a" }], { inPlace: true });
    expect(fs.readFile("/a-link")).toEqual(fs.readFile("/new"));
    expect(fs.stat("/a")).toMatchObject({ ino: inode, mode: 0o100600, nlink: 2 });
  });

  it("leaves a link in the way of a copy in place to the caller", () => {
    const { fs } = open();
    fs.writeFiles([
      { path: "/new", bytes: ENCODER.encode("new") },
      { path: "/kept", bytes: ENCODER.encode("kept") },
      { path: "/link", target: "kept" },
    ]);
    const entries = [
      { source: "/new", destination: "/first" },
      { source: "/new", destination: "/link" },
    ];
    const { copied, remaining } = fs.copyFiles(entries, { inPlace: true });
    expect([copied, fs.exists("/first")]).toEqual([1, true]);
    for (const link of [remaining, [{ source: "/link", destination: "/kept" }]]) {
      expect(() => fs.copyFiles(link, { inPlace: true })).toThrow(
        expect.objectContaining({ code: "ELOOP", path: link[0]?.destination }),
      );
    }
    expect(DECODER.decode(fs.readFile("/kept"))).toBe("kept");

    fs.copyFiles(entries);
    expect(fs.stat("/link")?.type).toBe("file");
    expect(DECODER.decode(fs.readFile("/kept"))).toBe("kept");
  });

  it("ends a batch in place before an entry that is refused", () => {
    const { fs } = open();
    fs.writeFiles(["/a", "/file"].map((path) => ({ path, bytes: ENCODER.encode(path) })));
    fs.makeDirectories(["/dir", "/source"]);
    fs.link("/a", "/same");
    for (const [code, source, destination] of [
      ["EINVAL", "/a", "/same"],
      ["EISDIR", "/a", "/dir"],
      ["EEXIST", "/source", "/file"],
    ] as const) {
      const refused = { source, destination };
      const first = { source: "/a", destination: `/new-${code}` };
      expect(() => fs.copyFiles([first, refused])).toThrow(expect.objectContaining({ code }));
      expect(fs.exists(first.destination)).toBe(false);
      const batch = fs.copyFiles([first, refused], { inPlace: true });
      expect(batch).toEqual({ copied: 1, remaining: [refused] });
      expect(() => fs.copyFiles(batch.remaining, { inPlace: true })).toThrow(
        expect.objectContaining({ code, path: destination }),
      );
    }
  });

  it.each([1, 1_000])("copies in place as if one by one, with a budget of %i", (budget) => {
    const { fs } = open();
    const copy = (...entries: ReadonlyArray<readonly [string, string]>): void => {
      let remaining = entries.map(([source, destination]) => ({ source, destination }));
      while (remaining.length > 0) {
        remaining = fs.copyFiles(remaining, { budget, inPlace: true }).remaining;
      }
    };
    const read = (path: string): string => DECODER.decode(fs.readFile(path));
    fs.writeFiles(
      ["a", "b", "c", "d"].map((name) => ({ path: `/${name}`, bytes: ENCODER.encode(name) })),
    );
    fs.link("/c", "/c-link");
    fs.link("/b", "/b-link");

    // Both names of one file are written: the last copy stays.
    copy(["/a", "/c"], ["/b", "/c-link"]);
    expect([read("/c"), read("/c-link"), fs.stat("/c")?.nlink]).toEqual(["b", "b", 2]);
    // The second copy reads what the first one wrote, the third writes what the second read.
    copy(["/a", "/b"], ["/b", "/d"], ["/c", "/b-link"]);
    expect([read("/b"), read("/d")]).toEqual(["b", "a"]);
  });

  it("creates the parents a shortened batch needs", () => {
    const { fs } = open();
    fs.writeFiles(["a", "c"].map((name) => ({ path: `/${name}`, bytes: ENCODER.encode(name) })));
    fs.link("/c", "/c-link");
    fs.mkdir("/dir");
    const entries = [
      { source: "/a", destination: "/new/child" },
      { source: "/a", destination: "/c" },
      { source: "/a", destination: "/c-link" },
      { source: "/dir", destination: "/new" },
    ];
    expect(fs.copyFiles(entries, { inPlace: true }).remaining).toEqual(entries.slice(2));
    expect(fs.stat("/new")?.type).toBe("dir");
    expect(DECODER.decode(fs.readFile("/new/child"))).toBe("a");
  });

  it("rejects copying a directory inside itself before mutation", () => {
    const { fs } = open();
    fs.writeFiles([{ path: "/source/file", bytes: ENCODER.encode("x") }]);
    const before = fs.rev();

    expect(() => fs.copyFiles([{ source: "/source", destination: "/source/copy" }])).toThrowError(
      expect.objectContaining({ code: "EINVAL" }),
    );
    expect(fs.rev()).toBe(before);
    expect(fs.stat("/source/copy")).toBeNull();
  });

  it("rejects corrupt source chunks before mutating", () => {
    const { db, fs } = open();
    fs.writeFile("/source", ENCODER.encode("valid"));
    const inode = fs.stat("/source")?.ino;
    if (inode === undefined) throw new Error("source inode missing");
    db.run("UPDATE fs_nodes SET size = 99 WHERE inode = ?", inode);
    const before = fs.rev();

    expect(() => fs.copyFiles([{ source: "/source", destination: "/copy" }])).toThrow(
      "invalid metadata",
    );
    expect(fs.rev()).toBe(before);
    expect(fs.stat("/copy")).toBeNull();
  });
});
