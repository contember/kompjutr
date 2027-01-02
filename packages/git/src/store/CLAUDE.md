# @kompjutr/git store — the Git SQLite store

The Git-owned schema and table families. SQLite contracts and routing limits
come from `@kompjutr/sqlite`; the DO filesystem owns its own `fs_*` schema.

## Module map

```text
index.ts       internal compatibility facade; consumers use this seam
core/          shared contracts, JSON paging, mutation guard, and the
               checkout mutation registry
database/      schema ownership, identities, lifecycle, and checkout registry
repository/    repository-scoped facade and scratch transactions
checkout/      composition root for one checkout-bound store
objects/       loose objects, object batching, and filesystem-content OID cache
refs/          refs, reflogs, configuration, and shallow boundaries
fetch/         promisor metadata and atomic fetch publication
indexes/       checkout/scratch indexes and filesystem change tracker
operations/    restartable merge, replay, and rebase state; the scoped
               integration workspace that owns plans, reservations, and touched
               snapshots
schema/        schema version 2; changes ship as forward migrations. A store
               migrated from 0.1.4 keeps an equivalent in-place
               `git_repositories` definition; never drop a table that has
               child rows (Durable Objects keep foreign keys on)
trees/         tree/commit projections and streaming walks
pack/          pack read, ingest, publication, deletion, and delta workspace
sparse/        the sparse capability contract; `do-fs` implements it
maintenance/   roots, reachability, sweep, and durable run control
@kompjutr/sqlite  database contract, GitError base, and routing limits
```

## Row ownership

`repo_id` owns shared objects, packs, refs, ordinary config, shallow state,
fetch state, direct-ref reflogs, projections, blob IDs, and maintenance.
Repository kind and default branch are repository-owned. A workspace repository
has exactly one primary checkout; a bare repository has no primary and may have
zero ordinary checkouts. Removing its last checkout keeps the repository.
Shared services and destruction never select a checkout. Direct-ref changes
append causal HEAD reflogs only for actual attached checkouts.

`checkout_id` owns the root, raw `HEAD`, index and tracker state, operation
journals, and `HEAD` reflog. `git_tree_sources` holds one projection per tree
OID, shared by every loose and packed copy and deleted with the last copy;
`git_tree_entries` is owned through its source surrogate. Projections are
derived rows created on demand (`trees/tree-closure.ts`, ADR-0030): a walk
projects a missing root's closure and a loose tree write its subtrees'
closure. Creating one bumps no source generation. `git_scratch_index*`
rows are transaction-local and never become maintenance roots. `git_commits`
holds one row per stored commit, written in the object's transaction (a packed
one's at pack publication) and deleted with the last copy; a NULL message marks a
row above the platform row ceiling, whose message and signature stay in the
object. `git_integration_*` rows are owned by one live `(repo_id, workspace_id)` inside a single transaction and are invisible to every
ordinary object, projection, promise and maintenance query. Integration output
is ordinary loose objects written in that same transaction; a fault rolls them
back, and unpublished ones are left for maintenance (ADR-0024). This boundary is
ADR-0003.

## Trust and cost rules

- Validate caller input before storage and untrusted network bytes at ingest.
  `STRICT` tables, schema `CHECK`s, and write-path validation establish the
  stored-row premise. `STRICT` owns storage classes; `CHECK`s carry only
  grammar, ranges, and enums, never a `typeof` prefix.
- Repository and checkout ids are `AUTOINCREMENT`, never reused once
  committed. Live facades and provisional clone owners are keyed by them.
- Reads trust rows. Decode driver values through `common/rows.ts`; a shape
  mismatch is `CorruptError`. Do not add SQL `typeof` witnesses, two-phase
  metadata preflights, or read-time re-authentication. Out-of-band mutation is
  undefined behavior (ADR-0004).
- Caller mistakes are `GitError`, never corruption. Keep that distinction when
  moving validation between a family and its facade.
- Promised blobs are metadata, not physical objects or maintenance roots. Only
  complete object publication removes their promise rows.
- Traversals use `db.iterate()`. `db.all()` is only for bounded result sets.
- Bound allocation with fixed page, batch, cache, queue, and structural caps.
  Do not introduce projected statement admission or a byte-accounting ledger.

## Packs and maintenance

Received packs stay compressed in 1 MiB `git_pack_data` rows. The delta
workspace separately uses operation-local 64 KiB chunks. Publication validates
the trailer. Parse-time checks require ordered offsets indexed exactly once;
publication checks that the stored physical-entry count matches the parsed count.
It does not re-read and re-inflate the pack. Only complete packs are readable.

Packs are self-contained. `git_pack_entries.base_offset` names a delta's base
inside the same pack; ingest converts REF deltas to it, rejects a base outside
the pack, and rejects a chain above `MAX_DELTA_DEPTH` (4,095, Git's
`pack-objects` limit), all with `ECORRUPT`. A read starts at the canonical
`git_pack_entries` row with the lowest `(pack_id, offset)` among complete
packs, through `pack/canonical.ts`, and follows base offsets within that pack.
OID probes pin `git_pack_entries_by_oid`; query-plan witnesses guard against a
repository-wide primary-key scan. Deletion needs no promotion or dependency check.
A read discovers its batch's delta closure in one graph query of at most `MAX_DELTA_DEPTH + 1`
entries and halves the batch while the closure is larger, so a single chain
always fits; it opens no transaction and writes nothing.

Loose objects are always zlib-deflated; maintenance never repacks them.
Ordinary ingest uses a renewable five-minute repository lease and monotonic pack
IDs. Maintenance owns no pack. One `maintenance()` call advances one bounded
durable action synchronously. Root mutations bump the repository epoch
and source changes bump `git_repositories.source_generation`; drift on either
identity restarts discovery before destructive work. A step that changes sources
adopts its own bump as the last statement of its transaction (ADR-0025).
Phases are `roots`, `mark`, `loose`, `packs`, `finish`; the loose and pack
phases classify and sweep in the same page. Sweep eligibility is 14 days after
stable classification, counted to the start of the run. Writing an object that is
already stored starts them again and bumps the root epoch; a commit or tag that only
a pack holds gets a loose copy, since a mixed pack has no age. Code that names a
stored object in no new object calls `ObjectTable.freshen`
(`objects/objects-freshen.ts`). What a new object names needs no call: when a run has
something to delete, its mark phase ends with a walk from every unreachable object
still inside its 14 days (`reachability/reachability-recent.ts`). Those marks carry
`ROOT_RECENT`: kept, not reachable, still counted down. That walk skips missing and
malformed content; the reachable walk fails on it.

Pack code derives from dgit (MIT). Keep the attribution headers when splitting
or moving it. `../diff/` is a separate LGPL boundary.
