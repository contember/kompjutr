# Architecture

## Package and runtime composition

Five lockstep packages separate shared contracts, the generic Git engine, and
the two runtime compositions:

```text
@kompjutr/sqlite    synchronous SQLite contracts, errors, limits, codecs
@kompjutr/drive     synchronous working-tree contracts
        │
        └──── @kompjutr/git       generic Git engine
                    │
                    ├── @kompjutr/do      Worker composition
                    └── @kompjutr/local   Unix Node.js composition
```

`@kompjutr/git/do-fs` is an isolated integration subpath used only by
`@kompjutr/do`. It owns mixed Git/filesystem SQL and receipt consumers that must
not enter the generic Git graph.

One Durable Object `Workspace` creates one `Database` over Durable Object
storage. The filesystem is available immediately; the Git database and client
are created on first access. Both domains use the same SQLite database.

```text
DurableObjectStorageLike
└── @kompjutr/do Database          SQL adapter and transaction boundary
    ├── Filesystem                 fs_* schema and bulk filesystem operations
    │   └── NodeFsCompat           synchronous Node-shaped facade
    └── SqliteGitDatabase          git_* schema and repository registry
        └── Git client             operations, CLI adapter, Smart HTTP

@kompjutr/do/shell                 separate query surface over Filesystem
@kompjutr/do Workspace             composition and optional ProcessHost
```

`@kompjutr/sqlite` is the shared storage contract. It defines structural SQLite
interfaces, normalizes rows and SQLite size failures, and owns routing limits
shared by both runtime graphs. `GitError` originates there because SQLite error
normalization sits below the Git domain; Git re-exports it and adds specific
subclasses.

There is no unscoped compatibility facade. The DO package exports `.`, `/fs`,
`/shell`, `/git-shell`, and `/testing`. The shell is not a `Workspace` property.
A consumer injects Git through the explicit `@kompjutr/do/git-shell` adapter.

`LocalWorkspace` uses `NodeSqliteDatabase` for Git state and `DiskDrive` for the
working tree. Both share one `RecoveryCoordinator` as their opaque mutation
scope. Virtual `/` maps to the configured host root. The SQLite database, lock,
recovery generations, and traversal spill runs remain outside that root.

## Domains and dependency direction

The DO package has two behavior domains over the shared database contract:

- `fs/` owns POSIX-shaped paths, nodes, content chunks, handles, and bulk file
  operations.
- `shell/` parses, plans, and executes bounded commands over `Filesystem`.
- `@kompjutr/git` owns Git objects, packs, refs, checkouts, protocol, operations,
  and public Git surfaces.

Git is layered bottom-up:

```text
common → diff | ignore | protocol → store → ops → client / cli / exports
```

`diff`, `ignore`, and `protocol` are independent peers. The store never imports
ops. Persisted journal codecs and capability contracts therefore live in the
store. Cross-package dependencies also point down: SQLite and drive contracts
import no runtime, generic Git imports only those contracts, and the DO and
local packages depend on generic Git rather than on each other.

Within a layer, cohesive command and table families live in semantic
subdirectories. These folders do not add dependency ranks. No source directory
contains more than 20 direct TypeScript files.

## Filesystem storage

The working tree is relational:

| Table | Owner | Purpose |
| --- | --- | --- |
| `fs_paths` | filesystem | canonical real path to inode |
| `fs_nodes` | filesystem | type, mode, size, timestamps, revision, link count |
| `fs_chunks` | filesystem | file content in 512 KiB rows |
| `fs_subtree_revs` | filesystem | per-directory revision marks behind `subtreeRev` |

Paths are resolved component by component before store access. Mutations update
path, node, and chunk state in one `transactionSync()` call and bump one
filesystem revision per public mutation. Scans use indexed path ranges and
keyset cursors. `scanStream` pages 1,000 rows per statement and holds no cursor
across a yield; a page that ends inside a pruned directory resumes past its
subtree. Discovery returns revision-bearing regular-file handles; batched
reads revalidate every handle before exposing content.

`subtreeRev(root)` is the revision scoped to one subtree: it moves when a call
changes anything at or below `root`, including a rename in or out and the
removal of an ancestor, and stays put for writes elsewhere. Each call marks the
parent directories of its entries and their ancestors in one upsert, and a
removal or rename also marks the replaced path; the read combines those marks
with the root's node revision in one statement
([ADR-0032](../decisions/0032-scope-filesystem-revisions-to-subtrees.md)).

### Mounted views

`createMountedFilesystem(fs, mounts)` (`@kompjutr/do/fs`) returns a
`Filesystem` over the same database that shows only its mounts. Each mount maps
an absolute canonical virtual path onto an existing real directory, `rw` or
`ro`; mount paths may not nest, sources may overlap. `fs` must come from
`createFilesystem`; the view shares its clock, revision, and paged-root cache
epoch. Its `subtreeRev` answers for a mount from the mount's source, above the
mounts with the newest of the mounts below, and with 0 outside them. The shell
runs over a view unchanged. Git does not: an injected `git`
command keeps the real filesystem and treats the shell's virtual `cwd` as a
real path, so the view does not confine it.

| Path | Behaviour |
| --- | --- |
| under a mount | translated by prefix to the source; results and error messages are translated back |
| ancestor of a mount | synthetic directory, mode `0555`, distinct negative inode, which holds for one view only, lists only its children |
| anything else | absent, without a statement: `stat` is `null`, reads are `ENOENT` |

Resolution is confined to the mount it starts in. A symlink whose target is
absolute, climbs above the source, or reaches another mount reads as absent: a
dangling link to `lstat`, `ENOENT` to reads, writes, and traversal, and
`realpath` throws `ENOENT`, also when a `..` follows the link. A kernel bind mount
would follow it. A mount at `/`
is the top of its namespace, as a chroot is: `..` at its root stays there and an
absolute target resolves from the source. A caller's own `..` after a mount
prefix leaves the mount as it would leave a bind mount; that path, and a
mutation path ending in `.` or `/`, costs one extra resolution statement. Targets written through the view are stored
verbatim.

| Mutation | Error |
| --- | --- |
| any write into an `ro` mount or a synthetic directory | `EROFS` |
| creating an absent path whose parent is synthetic, or with parents | `EROFS` |
| removing, renaming, or replacing a mount root, including through `.`, `/`, or links that resolve to it | `EBUSY` |
| `rename` or `link` between two mounts | `EXDEV` (`copyFiles` works) |

A call rooted inside one mount issues exactly the statements the unwrapped call
issues: one confined resolution, then the store's own page, batch, or
single-path statements. A root above the mounts costs nothing for synthetic
entries, one metadata read per mount root it lists, and one page statement per
covered mount, in `comparePaths` order with keyset cursors in virtual paths.
`tests/fs/mounted-cost.test.ts` witnesses both. A GLOB pattern is rewritten per
mount by consuming the virtual mount prefix in JS: the real pattern is exact
when the escaped source prefix fits the 50-byte cap, and otherwise starts with
`*` and is filtered against the virtual path, so the pattern stays pushed down
in one statement. A filtered page may be short and still carry a cursor.

## Local disk and recovery

`DiskDrive` resolves virtual paths component by component and rejects ancestor
symlinks that leave the host root when observed. Pure Node cannot make the
subsequent path-based call atomic with that check, so processes that ignore the
lifetime lock must not replace directory topology concurrently. DiskDrive
streams trees in Git UTF-8 order. Wide directories are sorted in fixed-size runs
under the state directory and merged with bounded fan-in; a fixed aggregate
frontier budget also spills deep traversals. The worktree is never materialized
as one path array. A scan that resumes `after` a path skips earlier entries and
whole earlier subtrees without a stat.

Exact directory aliases are rejected by device and inode identity. Portable Node
APIs do not identify bind-mounted ancestry, so pre-existing aliases of nested
worktree, state, or recovery directories are unsupported.

Local metadata observations use revisions leased from an independently committed
SQLite database, so outer Git rollback cannot reissue a live lease. Disk
`contentId` is always `null`, so Git rehashes content rather than trusting inode,
size, or timestamp equality.

Each coupled mutation starts `BEGIN IMMEDIATE` in the Node adapter and prepares
an undo transaction in the recovery directory. The journal records synced,
checksum-framed intents before a first-touch backup rename or temporary
replacement. A device check and durably journaled live rename probe qualify each
distinct worktree-parent/recovery pair. The SQLite recovery generation is
published in the same commit as Git state. Reopen compares that generation with
pending journals, then idempotently rolls disk state backward or forward before
exposing the workspace.

The state database persists the canonical root and recovery-directory identity.
Reopen rejects a mismatch before settlement. A root-keyed SQLite database beside
the worktree holds an exclusive transaction for the workspace lifetime, so
different state configurations contend; process exit releases the lock without
stale-owner takeover.

Transaction SQL exists only in `@kompjutr/local`. Shared and Worker-facing code
calls `transactionSync()` and never emits `BEGIN`, `COMMIT`, or `ROLLBACK`.

## Git storage and ownership

Repositories have an explicit workspace or bare kind. Workspace repositories
own one primary checkout; bare repositories start without any checkout and may
own ordinary explicit checkouts. Their default branch is repository metadata,
separate from every checkout's `HEAD`. `createGitServer()` binds a bare store
without constructing a filesystem or workspace. See the
[server reference](git-server.md) and
[ownership decision](../decisions/0032-serve-bare-repositories-with-explicit-checkouts.md).

Several repositories can share one database. Each repository can have several
checkout-bound views. The nearest registered checkout ancestor selects the
view, and nested checkout roots are excluded from parent worktree scans.
Worktree list and prune stat each checkout root through the drive; a missing
root, including one behind an ancestor symlink loop, is prunable.

| Owner | State |
| --- | --- |
| Repository (`repo_id`) | objects, packs, refs, ordinary config, shallow, fetch and promisor state, direct-ref reflogs, tree/commit projections, blob-ID cache, maintenance |
| Checkout (`checkout_id`) | canonical root, raw `HEAD`, index, tracker state, operation journal, checkout `HEAD` reflog |
| Tree projection (`repo_id`, `tree_oid`) | `git_tree_sources` row and its `git_tree_entries`, shared by every copy; created when a reader or a loose write first needs it, deleted with the last copy |
| Pack (`repo_id`, `pack_id`) | physical `git_pack_entries`, compressed data, and pending `git_pack_commit_staging` projections; projections publish atomically or disappear with the pack |
| Synchronous scratch transaction | named scratch indexes; rows never survive the callback and are not maintenance roots |
| Transfer (`repo_id`, `transfer_id`) | retained roots, expiry, SQL traversal frontier and paged object plan; released roots advance the maintenance epoch before bounded scratch cleanup |

`git_pack_entries` contains every physical copy, keyed by repository, pack and
offset. The shared canonical SQL fragment chooses the lowest `(pack_id, offset)`
among complete copies for each OID. An OID index supports that selection;
metadata joins return one row per OID. Publication checks physical entry count,
and deletion needs no ownership updates
([ADR-0031](../decisions/0031-derive-the-canonical-pack-copy-from-pack-entries.md)).

`packages/git/src/store/index.ts` is the facade. `store/database/` owns schema initialization
and repository/checkout routing. `store/repository/` composes repository-owned
families. `store/checkout/` composes a checkout-bound store. Other table-family
directories own objects, refs, config, shallow state, fetch publication,
indexes, reflogs, operation plans, packs, sparse projections, and maintenance.
Operation plans are immutable after creation. A transition may change only `phase`,
`empty_reason`, the `current_step` cursor, `current_parent_oid`,
`replayed_count` and `skipped_count`, `committer_name` and `committer_email`,
the current step's `outcome` and `result_oid`, and the bounded conflict
snapshot.

Neither runtime creates a `.git` directory. The Durable Object composition has
no external filesystem runtime; the local composition intentionally uses its
configured host working tree.

## Trusted-store contract

Validation happens at trust boundaries:

- Caller grammar, ranges, and options fail with `GitError`.
- Network framing, advertised values, pack trailers, object hashes, and pack
  membership are validated during ingest.
- Schema version and exact schema shape are validated when the Git store opens.
- Write paths and schema `CHECK` constraints validate values before they become
  stored state.

Reads trust rows written under that contract. `git/common/rows.ts` refines
driver values through `RowShape`, `expectText`, `expectSafeInteger`, and
`expectBlob`. A failed stored-row decode is `CorruptError`; it is not an
invitation to re-prove the row. Reads do not use SQL storage-class witnesses,
two-phase metadata preflights, or projection-to-object re-authentication.
Sparse fast-path sources are rows the store wrote, read through one capability;
`createGit` checks once that the capability reads the Git store's `Database`
and then trusts its results. Out-of-band mutation of `git_*` or `fs_*` tables
is undefined behavior.

Algorithm and concurrency checks remain. These include traversal cycle and
termination guards, arbitrary-iterable ordering checks, conditional transition
predicates, compare-and-swap checks, maintenance epochs, ingest leases,
provisional visibility, and the pack-deletion delta-closure check.

## Structural cost bounds

There is no projected statement admission rule and no accounting ledger threaded
through signatures. Work is bounded by construction:

- traversals and loose-object payload decoding use lazy `db.iterate()` cursors;
- merge joins retain only bounded lookahead;
- object, index, filesystem, protocol, journal, sparse, and maintenance-root
  work uses fixed pages and batch flush points;
- native selected-path projection retains at most 1,000 distinct paths, each
  with up to four conflict-stage index rows; native workspace hydration bounds
  its 1,000-path request and retained index rows; commit-tree snapshot uses one
  global 1,000-item counter across its materialized results. An unavailable fast
  path falls back to the generic streaming implementation without truncation;
- caches and queues have fixed capacities;
- a single-value or enumeration cap survives only when it names a real format,
  platform, memory, or structural failure;
- materialized results with explicit caps fail instead of truncating.

A byte budget is legitimate only when it charges bytes an operation actually
retains, such as the shell's intermediate pipeline buffers. Status retains at
most 30,000 tracked paths and 30,000 tracked directories; clean bounds its
materialized path collections and requires untracked names to fit the 8 KiB
stored-index path limit. `rm` scans at most 50,000 rows per source, retains at
most 10,000 pathspecs and 10,000 derived directories, and measures the actual
JSON payload of filesystem removal batches. None of these uses an estimated
JavaScript object size ([ADR-0005](../decisions/0005-bound-real-failures-and-measure-cost.md)).
Eager status still materializes its returned rows without a result count cap;
that result is distinct from the bounded tracked-path snapshot.

At most 1,000 SQL statements and less than 100 MiB of process-transient memory
per representative operation are benchmark targets. A target miss is
optimization evidence, not a runtime refusal.

The memory harness runs each scenario twice under a CPU lease: calibration and
a capped run. The capped run uses an independent 512 MiB cgroup as a runaway
witness. Process memory is the reset `VmHWM` minus the immediate same-run
baseline, not the cgroup total. The current suite has 12 scenarios. All 12
capped scenarios pass the sub-100 MiB process target; the largest recorded
capped transient is 54,423,552 bytes.

## Objects, packs, and projections

Loose objects are zlib-compressed at every size and split into 1 MiB
`git_object_chunks` rows. Maintenance never repacks them. A loose read joins metadata and
ordered payload rows in one cursor, retains only the final output plus the
current payload feed and fixed inflater state, and checks sequence, encoded
size, inflate progress, and final size while decoding. Incoming packs stay
compressed and are split into 1 MiB `git_pack_data` rows. The pack delta
workspace uses a separate operation-local pool of 64 KiB chunks; that size is
not the database row size. No object above 48 MiB is ever stored: reads
materialise one object as a single buffer, so the worktree stat, loose write
paths, pack ingest, and the `size` `CHECK`s all refuse it with `E2BIG` at the
boundary.

Trees are projected on demand
([ADR-0030](../decisions/0030-project-trees-on-demand.md)). A tree OID has no
projection row, an unprojectable `complete = 0` row (an oversized tree), or a
`complete = 1` projection. The projected set is downward-closed: a projected
tree's subtrees are projected or unprojectable. A tree walk whose root has no
row closes its cursor, projects the root's closure through the object reader in
one transaction, and runs once more. A loose tree write projects the tree and
its subtrees' closure in the same transaction, so a written tree must name
present subtrees. Pack ingest projects no tree, and maintenance parses
unprojected trees without projecting them. A sweep transaction that deletes
storage first deletes the projections of every tree its run did not mark, so
paging order cannot leave a projection naming a swept subtree.

Pack ingest is provisional:

```text
pending metadata
→ streamed 1 MiB pack rows
→ object and delta indexes, plus the pack reference collector (fetch only)
→ commit projections
→ trailer and parse-time membership validation
→ complete pack: reference check and promise insert (fetch only)
→ ref publication
```

A network fetch passes a connectivity option to ingest. While objects resolve,
an in-memory table keyed by binary OID records each object's type and the types
its references expect. Publication type-checks the pack's own references,
promises the unresolved blobs of a filtered fetch, and resolves every other
reference ([ADR-0029](../decisions/0029-check-fetched-connectivity-per-pack.md)).
A store that was fresh at fetch start resolves nothing outside the fetch's
packs. Any other store resolves an external commit or tag through one cached
walk of the commits reachable from the refs and checkout `HEAD`s the fetch
began with, an external blob by presence or promise, and an external tree
through the tree walk of a proven commit's root tree or of the tree's own
closure.

Only complete packs are readable. Parsing requires ordered offsets indexed
exactly once. Publication checks that the stored physical-entry count matches
the parsed count; it does not re-read and re-inflate the whole pack. Every pack
is self-contained: a delta's base is an entry of the same pack. Deletion lets
the canonical lookup select the next complete copy and checks no dependency.
Loose objects shadow packed objects for reads.

Tree objects are parsed into edge rows once per tree OID, when the first copy
is stored; a later loose or packed copy writes no entries. Tree walks use one
recursive SQLite cursor and read no object BLOBs. A subtree with no source row
is an absent object, and the walk fails with `ENOTFOUND`; a subtree whose source
is incomplete fails with `ECORRUPT`.
Every commit, loose or packed, has one `git_commits` row, written atomically
with the commit's visibility (a packed commit's at pack publication). A row that
would exceed the Durable Object ~2 MB row ceiling stores message and signature
as NULL; readers that need them parse the object. A reachable commit without a
row is `ECORRUPT`, and the graph walk charges its retained state from
`object_size`. Hot
status, diff, checkout, add, reset, and commit paths merge ordered streams and
batch unresolved content reads and writes. The successful eager tracker-backed
sparse status path hydrates only the bounded dirty and baseline-to-HEAD
candidates and classifies exact renames from those rows; fallback full status
and `statusStream()` retain the ordered HEAD/index/worktree merge.

`blob:none` partial clones keep the complete commit/tree graph and record absent
blob OIDs in `git_promised_blobs`. Promises are metadata, not physical objects:
ordinary object availability remains false until a complete loose object or pack
atomically removes the promise. Async content operations hydrate exact missing
OID batches under one aggregate operation cap and ingest self-contained backfill
packs; synchronous reads fail with `EPROMISED`. Maintenance accepts promised
missing blobs only as terminal leaves.

## Concurrency seams

Local mutations finish inside synchronous SQLite transactions. Code never emits
SQL transaction statements. A supported public Git mutation acquires an
uncommitted `git_meta` guard row inside its outer transaction; same-stack public
mutation re-entry fails with `EREENTRANT`, while internal owned seams compose
without reacquiring it. The owner removes the row before commit, and rollback
leaves none. This is local transaction serialization, not a lease or a
cross-process lock
([ADR-0006](../decisions/0006-own-local-git-mutations-with-sqlite-transactions.md)).

Clone, fetch, push, pull, and promise-hydrating content
operations cross asynchronous boundaries after repository state has opened.
No guarded repository, index, or worktree publication phase holds the local
mutation guard across `await`; a later guarded publication phase reacquires it
and repeats its authoritative durable checks. Fetch generations and namespaces,
pack-stream checkpoints, and other async ownership use their own transactions,
epochs, CAS, or leases rather than the local mutation guard.

- Clone hides partial state behind a renewable provisional owner, fenced by its
  repository id, never reused once committed.
- Ordinary pack ingest uses one renewable five-minute generation lease per
  repository. A live competitor gets `EBUSY`; an expired owner is fenced with
  `ESTALE`.
- Fetch publication uses durable namespace generations, exact ref snapshots,
  shallow revisions, and atomic publication.
- Ref updates and integration publication use expected-state CAS checks.
- Maintenance consumes each root source as a single decoded keyset page and
  operation journals through bounded root pages. A repository root epoch
  restarts discovery before destructive work. Maintenance owns no pack.
- Pending pack objects are durable but invisible, and ingest writes no tree
  projection. Complete packs may survive a stale publication and be reused.
- A tree walk can write: projecting a closure runs in its own nested
  `transactionSync`, and the walk closes its cursor first. Another stream's
  open cursor is not advanced inside that scope, so a failed closure rolls back
  without invalidating it.

One live `Workspace` represents one Durable Object isolate. A second facade over
the same storage is a cold replacement after eviction, not a concurrent peer.
The complete outcome matrix is in [concurrency.md](concurrency.md).

## Structural witnesses

Architecture rules are executable checks:

- `tests/import-graph.test.ts` parses every source import, including
  type-only ones, and enforces package, Git-layer and DO-domain direction:
  `diff`, `ignore` and `protocol` may not import one another, and
  `db` ← `fs` ← `shell` ← `runtime` inside `@kompjutr/do`, with Git reachable
  only from `runtime` and the top-level DO entry files. Fixture edges prove
  each rule. It also keeps the value-import graph acyclic.
- `tests/public-exports.test.ts` keeps the root and Git entrypoint surfaces
  aligned through the restructure.
- `tests/trusted-read-policy.test.ts` exhaustively classifies the changed
  ordinary-read scopes. It rejects storage-class, authentication-shaped BLOB
  casts, `length`/`hex` witnesses, metadata preflights, detached journal
  identity, whole-journal topology/object authentication, and re-planning in
  journal continuations without banning
  schema, write, ingest, stale-handle, JSON-ordinal, or exact algorithmic
  boundaries.
- The source-file ceiling witness rejects any `packages/*/src/**/*.ts` file at or above 500
  lines.
- The same source-structure witness rejects any directory under `packages/*/src/` with more
  than 20 direct TypeScript files.

Behavior remains covered by Git parity, filesystem conformance, end-to-end
journeys, and the focused store, pack, maintenance, and concurrency suites.
