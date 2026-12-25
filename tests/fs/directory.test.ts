// `directory` names a directory by its inode, so a caller finds it again after a move.

import { describe, expect, it } from "vitest";

import { createFilesystem } from "../../packages/do/src/fs/filesystem.js";
import { createMountedFilesystem } from "../../packages/do/src/fs/mounted/view.js";
import type { Filesystem } from "../../packages/do/src/fs/types.js";
import { TestDatabase } from "../helpers/db.js";
import { SqliteTestStorage } from "../helpers/storage.js";

function open(): { fs: Filesystem; storage: SqliteTestStorage } {
  const storage = new SqliteTestStorage();
  const fs = createFilesystem(new TestDatabase(storage), { now: () => 0 });
  fs.makeDirectories(["/a/d/s", "/b"]);
  fs.writeFiles([
    { path: "/a/f", bytes: new Uint8Array(1) },
    { path: "/link", target: "a/d" },
    { path: "/loop", target: "loop" },
    { path: "/dangling", target: "nope" },
  ]);
  return { fs, storage };
}

function inode(fs: Filesystem, path: string): number {
  const stat = fs.stat(path);
  if (stat === null) throw new Error(`nothing at ${path}`);
  return stat.ino;
}

describe("directory", () => {
  it("finds a directory by a path, through links as well", () => {
    const { fs } = open();
    const found = { path: "/a/d", inode: inode(fs, "/a/d"), parent: inode(fs, "/a") };
    for (const path of ["/a/d", "/link", "/a/./d/", "/link/s/.."]) {
      expect(fs.directory(path), path).toEqual(found);
    }
    expect(fs.directory("/link/s")?.path).toBe("/a/d/s");
    const root = inode(fs, "/");
    expect(fs.directory("/")).toEqual({ path: "/", inode: root, parent: root });
  });

  it("finds nothing else", () => {
    const { fs } = open();
    for (const path of ["/a/f", "/nope", "/a/f/x", "/nope/..", "/loop", "/dangling"]) {
      expect(fs.directory(path), path).toBeNull();
    }
    expect(fs.directory(inode(fs, "/a/f"))).toBeNull();
    expect(fs.directory(inode(fs, "/link"))).toBeNull();
    expect(fs.directory(1_000_000)).toBeNull();
  });

  it("follows an inode through renames, and never to a new directory of the same name", () => {
    const { fs } = open();
    const at = inode(fs, "/a/d/s");
    fs.rename("/a", "/b/a");
    fs.rename("/b/a/d", "/d");
    expect(fs.directory(at)).toEqual({ path: "/d/s", inode: at, parent: inode(fs, "/d") });
    fs.removeFiles(["/d/s"], { recursive: true });
    fs.mkdir("/d/s");
    expect(fs.directory(at)).toBeNull();
  });

  it("takes one statement by a real path or an inode", () => {
    const { fs, storage } = open();
    const at = inode(fs, "/a/d/s");
    for (const by of ["/a/d/s", at]) {
      const before = storage.statementCount;
      fs.directory(by);
      expect(storage.statementCount - before).toBe(1);
    }
  });
});

describe("directory in a mounted view", () => {
  function view() {
    const { fs: base } = open();
    base.writeFiles([{ path: "/a/out", target: "/b" }]);
    const fs = createMountedFilesystem(base, [
      { path: "/w/one", source: "/a", mode: "rw" },
      { path: "/w/two", source: "/a", mode: "rw" },
      { path: "/opt/deep", source: "/a/d", mode: "ro" },
    ]);
    return { base, fs };
  }

  it("names view paths, and the view's own directory above a mount", () => {
    const { base, fs } = view();
    const above = fs.directory("/w");
    expect(above).toMatchObject({ path: "/w", parent: fs.directory("/")?.inode });
    expect(fs.directory("/w/one")).toEqual({
      path: "/w/one",
      inode: inode(base, "/a"),
      parent: above?.inode,
    });
    expect(fs.directory("/w/two/d/s")).toEqual({
      path: "/w/two/d/s",
      inode: inode(base, "/a/d/s"),
      parent: inode(base, "/a/d"),
    });
  });

  it("picks the mount a directory was seen in", () => {
    const { base, fs } = view();
    const at = inode(base, "/a/d/s");
    for (const seen of ["/w/one/d/s", "/w/two/d/s", "/opt/deep/s"]) {
      expect(fs.directory(at, seen)?.path).toBe(seen);
    }
    fs.rename("/w/one/d/s", "/w/one/moved");
    expect(fs.directory(at, "/w/two/d/s")?.path).toBe("/w/two/moved");
    // No longer in the mount it was seen in, but in another one.
    expect(fs.directory(at, "/opt/deep/s")?.path).toBe("/w/one/moved");
  });

  it("does not find what no mount shows", () => {
    const { base, fs } = view();
    expect(fs.directory(inode(base, "/b"))).toBeNull();
    expect(fs.directory(inode(base, "/"))).toBeNull();
    for (const path of ["/b", "/w/one/out", "/w/one/out/..", "/w/three", "/w/one/f"]) {
      expect(fs.directory(path), path).toBeNull();
    }
    const at = inode(base, "/a/d/s");
    base.rename("/a/d/s", "/b/s");
    expect(fs.directory(at, "/w/one/d/s")).toBeNull();
  });

  it("finds its own directory by the path when the mounts have changed", () => {
    const { base, fs } = view();
    const at = fs.directory("/w")?.inode;
    if (at === undefined) throw new Error("expected a directory");
    expect(fs.directory(at)?.path).toBe("/w");
    const changed = createMountedFilesystem(base, [
      { path: "/etc/x", source: "/a", mode: "rw" },
      { path: "/w/one", source: "/a", mode: "rw" },
    ]);
    expect(changed.directory(at, "/w")?.path).toBe("/w");
    const without = createMountedFilesystem(base, [
      { path: "/etc/x", source: "/a", mode: "rw" },
      { path: "/usr/one", source: "/a", mode: "rw" },
    ]);
    expect(without.directory(at, "/w")).toBeNull();
  });
});
