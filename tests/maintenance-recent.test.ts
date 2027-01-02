import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Workspace } from "../packages/do/src/runtime/workspace.js";
import { createGit } from "../packages/git/src/client.js";
import { utf8 } from "../packages/git/src/common/bytes.js";
import { type CheckoutStore, SqliteGitDatabase } from "../packages/git/src/store/index.js";
import { GC_GRACE_MS } from "../packages/git/src/store/maintenance/sweep.js";
import { TestDatabase } from "./helpers/db.js";
import {
  blobObject,
  commitObject,
  type PackObject,
  packed,
  packOf,
  tagObject,
  treeObject,
} from "./helpers/fetch-pack.js";
import { slices } from "./helpers/git.js";
import { SqliteTestStorage } from "./helpers/storage.js";
import { localFixture } from "./local/helpers.js";

type Kind = "loose" | "packed";
type StoredObject = PackObject & { oid: string };

const START = 1_800_000_000_000;
const MAX_CALLS = 2_000;
const LAYOUTS = [
  ["Durable Object", "loose"],
  ["Durable Object", "packed"],
  ["local", "loose"],
  ["local", "packed"],
] as const;
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** One repository with a single commit on main, in either composition. */
async function repository(composition: "Durable Object" | "local") {
  const clock = { value: START };
  const options = {
    now: () => clock.value,
    defaultGitIdentity: { name: "Recent", email: "recent@example.com" },
  };
  const open = () => {
    if (composition === "Durable Object") {
      const storage = new SqliteTestStorage();
      const workspace = new Workspace({ storage, git: createGit(), ...options });
      const db = new TestDatabase(storage);
      return {
        dir: "/repo",
        git: workspace.git,
        write: (path: string, text: string) =>
          workspace.filesystem.writeFiles([{ path, bytes: utf8.encode(text) }]),
        // A fresh database reads storage, never a warm object cache.
        database: () => new SqliteGitDatabase(db),
        storage,
      };
    }
    const fixture = localFixture();
    const workspace = fixture.workspace(options);
    cleanups.push(() => {
      workspace.close();
      fixture.dispose();
    });
    return {
      dir: "/",
      git: workspace.git,
      write: (path: string, text: string) => writeFileSync(join(fixture.root, path), text),
      database: () => workspace.gitDatabase,
      storage: null,
    };
  };
  const { dir, git, write, database, storage } = open();
  const store = (): CheckoutStore => {
    const opened = database();
    return opened.openCheckout(opened.findCheckout(dir) ?? expect.fail("no checkout"));
  };
  await git.init({ dir });
  write(dir === "/" ? "/live.txt" : `${dir}/live.txt`, "live\n");
  await git.add({ dir, paths: ["live.txt"] });
  const head = (await git.commit({ dir, message: "live" })).oid;
  /** Packs hold one object each: what keeps one must not keep the next by chance. */
  const put = async (kind: Kind, objects: readonly PackObject[]) => {
    for (const object of objects) {
      if (kind === "packed") await store().packs.ingest(slices(packOf([object]), 1024));
      else store().write(object.type, object.data);
    }
  };
  const sweep = async () => {
    for (let calls = 0; calls < MAX_CALLS; calls++) {
      const result = await git.maintenance({ dir });
      if (result.status === "complete") return result;
    }
    throw new Error("maintenance did not complete");
  };
  const until = async (phase: string) => {
    for (let calls = 0; calls < MAX_CALLS; calls++) {
      if ((await git.maintenance({ dir })).phase === phase) return;
    }
    throw new Error(`maintenance did not reach ${phase}`);
  };
  const stored = (objects: readonly StoredObject[]) =>
    objects.filter(({ oid }) => store().typeAndSize(oid) !== null).map(({ oid }) => oid);
  return { clock, dir, git, storage, head, store, put, sweep, until, stored };
}

const oids = (objects: readonly StoredObject[]) => objects.map(({ oid }) => oid);

function snapshot(text: string) {
  const file = blobObject(text);
  const below = treeObject([{ mode: "100644", name: "a.txt", oid: file.oid }]);
  const root = treeObject([{ mode: "40000", name: "d", oid: below.oid }]);
  return { root, objects: [file, below, root] };
}

/** `length` commits, oldest first, each with a tree of its own. */
function history(length: number) {
  const objects: StoredObject[] = [];
  let tip: StoredObject | null = null;
  for (let index = 0; index < length; index++) {
    const { root, objects: content } = snapshot(`file ${index}\n`);
    tip = commitObject(root.oid, tip === null ? [] : [tip.oid], `old ${index}`);
    objects.push(...content, tip);
  }
  return { tip: tip ?? expect.fail("empty history"), objects };
}

describe.each(LAYOUTS)(
  "maintenance keeps what a recent object names: %s, %s",
  (composition, kind) => {
    it("keeps an old parent with its history until a ref names the commit", async () => {
      const repo = await repository(composition);
      const { clock, dir, git } = repo;
      const old = history(5);
      const other = blobObject("forgotten\n");
      await repo.put(kind, [...old.objects, other]);
      await repo.sweep();
      clock.value += GC_GRACE_MS + 1;

      const commit = await git.commitTree({
        dir,
        message: "new",
        tree: `${repo.head}^{tree}`,
        parent: [old.tip.oid],
      });
      await repo.sweep();
      await git.updateRef({ dir, ref: "refs/checkpoints/one", value: commit });

      expect(repo.stored(old.objects)).toEqual(oids(old.objects));
      expect(repo.stored([other])).toEqual([]);
      expect(await git.log({ dir, ref: commit })).toHaveLength(6);
      await repo.sweep();
      clock.value += GC_GRACE_MS + 1;
      await repo.sweep();
      expect(repo.stored(old.objects)).toEqual(oids(old.objects));
    });

    it("keeps an old tree with its content until a ref names the commit", async () => {
      const repo = await repository(composition);
      const { clock, dir, git } = repo;
      const old = snapshot("old\n");
      const other = blobObject("forgotten\n");
      await repo.put(kind, [...old.objects, other]);
      await repo.sweep();
      clock.value += GC_GRACE_MS + 1;

      const commit = await git.commitTree({ dir, message: "new", tree: old.root.oid });
      await repo.sweep();
      await git.updateRef({ dir, ref: "refs/checkpoints/one", value: commit });

      expect(repo.stored(old.objects)).toEqual(oids(old.objects));
      expect(repo.stored([other])).toEqual([]);
      expect((await git.catFile({ dir, oid: commit, filepath: "d/a.txt" })).bytes).toEqual(
        utf8.encode("old\n"),
      );
      await repo.sweep();
    });

    it("keeps old content under a tree and a tag written directly", async () => {
      const repo = await repository(composition);
      const [inTree, inTag] = [snapshot("in a tree\n"), history(2)];
      await repo.put(kind, [...inTree.objects, ...inTag.objects]);
      await repo.sweep();
      repo.clock.value += GC_GRACE_MS + 1;

      const tree = treeObject([{ mode: "40000", name: "old", oid: inTree.root.oid }]);
      const tag = tagObject(inTag.tip.oid, "commit", "old");
      await repo.put(kind, [tree, tag]);
      const result = await repo.sweep();

      const kept = [...inTree.objects, ...inTag.objects, tree, tag];
      expect(repo.stored(kept)).toEqual(oids(kept));
      // Kept is not reachable: only the commit on main, its tree and its file are.
      expect(result.reachableObjects).toBe(3);
    });

    it("collects an old history that no recent object names", async () => {
      const repo = await repository(composition);
      const old = history(5);
      await repo.put(kind, old.objects);
      await repo.sweep();
      repo.clock.value += GC_GRACE_MS + 1;
      const recent = blobObject("recent, names nothing\n");
      await repo.put(kind, [recent]);

      expect(await repo.sweep()).toMatchObject({ reclaimedObjects: old.objects.length });
      expect(repo.stored(old.objects)).toEqual([]);
      expect(repo.stored([recent])).toEqual([recent.oid]);
    });

    it("collects what it kept once the object naming it is old as well", async () => {
      const repo = await repository(composition);
      const { clock, dir, git } = repo;
      const old = history(3);
      await repo.put(kind, old.objects);
      await repo.sweep();
      clock.value += GC_GRACE_MS + 1;
      const options = { dir, message: "new", tree: `${repo.head}^{tree}`, parent: [old.tip.oid] };
      const commit = await git.commitTree(options);

      const kept = await repo.sweep();
      expect(kept.nextEligibleAt).toBe(clock.value + GC_GRACE_MS);
      // No run before then: what is left waits for the commit, not for its own countdown.
      clock.value += GC_GRACE_MS - 1;
      expect(await git.maintenance({ dir })).toEqual(kept);
      expect(repo.stored(old.objects)).toEqual(oids(old.objects));
      clock.value++;
      await repo.sweep();
      expect(repo.stored(old.objects)).toEqual([]);
      expect(repo.store().typeAndSize(commit)).toBeNull();
    });

    it.each(kind === "loose" ? ["mark", "loose"] : ["mark", "loose", "packs"])(
      "keeps the parent of an old commit written again during %s",
      async (phase) => {
        const repo = await repository(composition);
        const old = history(3);
        const again = commitObject(old.objects[2]?.oid ?? "", [old.tip.oid], "again");
        await repo.put(kind, [...old.objects, again]);
        await repo.sweep();
        repo.clock.value += GC_GRACE_MS + 1;
        await repo.until(phase);

        // Nothing new is stored: only the countdown of the commit starts again.
        repo.store().write(again.type, again.data);
        await repo.sweep();
        expect(repo.stored([...old.objects, again])).toEqual(oids([...old.objects, again]));
      },
    );

    it.each([
      ["the old history", -1],
      ["the naming commit", 5],
    ])("decides by the time a run started when %s turns old during it", async (_name, start) => {
      const repo = await repository(composition);
      const { clock, dir, git } = repo;
      const drift = (name: string) =>
        git.updateRef({ dir, ref: `refs/tags/${name}`, value: repo.head });
      const old = history(2);
      await repo.put(kind, old.objects);
      await repo.sweep();
      clock.value += 10;
      const recent = commitObject(old.objects[2]?.oid ?? "", [old.tip.oid], "recent");
      await repo.put(kind, [recent]);
      await drift("nominate");
      await repo.sweep();

      clock.value = START + GC_GRACE_MS + start;
      await drift("start");
      await repo.until("loose");
      clock.value += 10;
      const all = [...old.objects, recent];
      const result = await repo.sweep();
      expect(repo.stored(all)).toEqual(oids(all));
      expect(result.nextEligibleAt).toBeLessThanOrEqual(clock.value);
      clock.value = START + GC_GRACE_MS + 10;
      await repo.sweep();
      expect(repo.stored(all)).toEqual([]);
    });

    it("does not fail on a recent object whose content is gone or malformed", async () => {
      const repo = await repository(composition);
      const victim = blobObject("victim\n");
      await repo.put(kind, [victim]);
      await repo.sweep();
      repo.clock.value += GC_GRACE_MS + 1;
      const gone = blobObject("never stored\n").oid;
      const dangling = commitObject(gone, [gone], "dangling");
      const mistyped = commitObject(repo.head, [], "its tree is a commit");
      const malformed = packed("tag", utf8.encode("object nothing\n\n"));
      await repo.put(kind, [dangling, mistyped, malformed]);

      await repo.sweep();
      expect(repo.stored([victim])).toEqual([]);
      expect(repo.stored([dangling, mistyped, malformed])).toHaveLength(3);
    });
  },
);

it("keeps the history of an old parent that shares a pack with a reachable object", async () => {
  const repo = await repository("Durable Object");
  const { clock, dir, git, store } = repo;
  const old = history(3);
  const reachable = blobObject("reachable\n");
  await repo.put("packed", old.objects.slice(0, -1));
  // The parent's pack never counts down, while each pack below it does.
  await store().packs.ingest(slices(packOf([reachable, old.tip]), 1024));
  await git.updateRef({ dir, ref: "refs/tags/blob", value: reachable.oid });
  await repo.sweep();
  clock.value += GC_GRACE_MS + 1;
  const tree = `${repo.head}^{tree}`;
  const commit = await git.commitTree({ dir, message: "new", tree, parent: [old.tip.oid] });
  await repo.sweep();
  await git.updateRef({ dir, ref: "refs/checkpoints/one", value: commit });
  expect(repo.stored(old.objects)).toEqual(oids(old.objects));
  await repo.sweep();
});

it.each(["loose", "packed"] as const)(
  "keeps what a commit names that is written again and shares a pack with a reachable object: %s",
  async (kind) => {
    const { clock, dir, git, ...repo } = await repository("Durable Object");
    const twin = await repository("Durable Object");
    const old = history(2);
    const { root, objects } = snapshot("old tree\n");
    const content = [...old.objects, ...objects];
    await repo.put(kind, content);
    await twin.put("loose", content);
    await repo.sweep();
    clock.value += GC_GRACE_MS + 1;
    twin.clock.value = clock.value;
    const options = { dir, message: "new", tree: root.oid, parent: [old.tip.oid] };
    const oid = await twin.git.commitTree(options);
    const reachable = blobObject("reachable\n");
    const same = twin.store().read(oid) ?? expect.fail("no commit");
    await repo.store().packs.ingest(slices(packOf([reachable, same]), 1024));
    await git.updateRef({ dir, ref: "refs/tags/blob", value: reachable.oid });

    expect(await git.commitTree(options)).toBe(oid);
    await repo.sweep();
    await git.updateRef({ dir, ref: "refs/checkpoints/one", value: oid });
    expect(repo.stored(content)).toEqual(oids(content));
    await repo.sweep();
  },
);

it("spends one step of a call on each page of recent packs, whatever packs are empty", async () => {
  const repo = await repository("Durable Object");
  const victim = blobObject("victim\n");
  await repo.put("packed", [victim]);
  await repo.sweep();
  repo.clock.value += GC_GRACE_MS + 1;
  for (let pack = 0; pack < 70; pack++) await repo.store().packs.ingest(slices(packOf([]), 1024));
  const histogram = new Map<string, number>();
  if (repo.storage === null) throw new Error("no storage");
  repo.storage.histogram = histogram;
  await repo.sweep();
  const reads = [...histogram].filter(([sql]) => sql.includes("maintenance-recent-pack-entries"));
  expect(reads).toEqual([]);
  expect(repo.stored([victim])).toEqual([]);
});

it.each(["loose", "packs"] as const)(
  "restarts a sweep that an older version left in %s, once",
  async (phase) => {
    const repo = await repository("Durable Object");
    const { clock, dir, git, storage } = repo;
    if (storage === null) throw new Error("no storage");
    const kind = phase === "packs" ? "packed" : "loose";
    const old = history(2);
    await repo.put(kind, old.objects);
    await repo.sweep();
    clock.value += GC_GRACE_MS + 1;
    const tree = `${repo.head}^{tree}`;
    const commit = await git.commitTree({ dir, message: "new", tree, parent: [old.tip.oid] });
    await repo.until(phase);
    // What 0.1.17 leaves: marks of reachable objects only, and no record of the walk.
    storage.db.exec(`DELETE FROM git_maintenance_objects WHERE source_mask & 256;
      DELETE FROM git_meta WHERE key = 'maintenance_recent_walk'`);
    const epoch = () =>
      storage.db.prepare("SELECT root_epoch FROM git_maintenance_control").get()?.root_epoch;
    const before = Number(epoch());

    repo.store();
    expect(epoch()).toBe(before + 1);
    repo.store();
    expect(epoch()).toBe(before + 1);
    await repo.sweep();
    await git.updateRef({ dir, ref: "refs/checkpoints/one", value: commit });
    expect(repo.stored(old.objects)).toEqual(oids(old.objects));
  },
);

it("walks every page of recent objects, in the loose store and in one pack", async () => {
  const repo = await repository("Durable Object");
  const histories = [history(2), snapshot("in a pack\n")] as const;
  const onlyLoose = snapshot("named by the last loose object only\n");
  await repo.put("packed", onlyLoose.objects);
  for (const { objects } of histories) await repo.put("packed", objects);
  await repo.sweep();
  repo.clock.value += GC_GRACE_MS + 1;
  const blobs = (name: string) =>
    Array.from({ length: 300 }, (_, index) => blobObject(`${name} ${index}\n`));
  const loose = blobs("loose");
  const inPack = blobs("pack");
  // The last of its page order: the largest OID, and the last offset of the pack.
  const last = loose.reduce((left, right) => (left.oid > right.oid ? left : right)).oid;
  let attempt = 0;
  let commit = commitObject(onlyLoose.root.oid, [], "0");
  while (commit.oid < last) {
    commit = commitObject(onlyLoose.root.oid, [], String(++attempt));
  }
  await repo.put("loose", [...loose, commit]);
  const tree = treeObject([{ mode: "40000", name: "old", oid: histories[1].root.oid }]);
  const parent = commitObject(tree.oid, [histories[0].tip.oid], "in the pack");
  await repo.store().packs.ingest(slices(packOf([...inPack, tree, parent]), 1024));
  await repo.sweep();
  const kept = [...histories[0].objects, ...histories[1].objects, ...onlyLoose.objects];
  expect(repo.stored(kept)).toEqual(oids(kept));
});
