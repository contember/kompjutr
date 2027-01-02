# Concurrency and restart model

kompjutr relies on SQLite transactions for local mutations and explicit durable
checkpoints for work that must cross an asynchronous boundary. Supported public
Git mutation boundaries acquire one uncommitted `git_meta` guard row inside the
outer `transactionSync()`. A nested public mutation on the same database fails
with `EREENTRANT`; internal owned seams compose without reacquiring the guard.
The successful owner deletes the row before commit, and rollback leaves no
committed guard.

## Runtime transaction owners

In `@kompjutr/do`, `Database.transactionSync()` delegates every nesting level to
Durable Object storage, which nests with SQLite savepoints: a nested closure that
throws is rolled back alone and the outer transaction may still commit. Git and
the relational filesystem use that same database and the storage object is their
opaque mutation scope.

In `@kompjutr/local`, one lifetime process lock excludes a second local writer.
The lock is an exclusive transaction in a root-keyed SQLite database beside the
worktree and is released by the kernel when its process exits. Alternate state
configurations therefore contend. `NodeSqliteDatabase.transactionSync()` owns
`BEGIN IMMEDIATE`, `COMMIT`, and `ROLLBACK`; each nested call uses a SQLite
savepoint. A failed nested scope immediately rolls back its SQL changes,
including transactional metadata and TEMP schema changes. Its SQL changes are
no longer readable by the outer closure. If the failed scope recorded disk
effects, the outer transaction also becomes abort-only and refuses commit with
`ERECOVERY`: disk work cannot be undone independently. A caught SQL-only failure,
including the `EREENTRANT` rejection above, leaves the outer transaction
committable. A failed drive operation can also mark the transaction abort-only
before recording an effect.

A packed read opens no transaction and writes nothing. It discovers a batch's
delta closure in one bounded graph query and halves the batch while the closure
is larger, so on `@kompjutr/local` a read-only caller never takes the writer
reservation.

On a physical-row cache miss, packed object resolution selects only the
compressed byte span needed from each SQLite chunk. It consumes those slices
one row at a time and never caches a partial slice as a full row. Existing
full-row cache hits remain usable; sequential ingest range reads retain their
whole-row batching. Sparse graph walks therefore avoid copying a 1 MiB BLOB
for each small structural object.

Local cursors created or advanced in a rolled-back scope are closed before SQL
rollback; advancing them again fails with `ESTALE`. This includes unstarted
cursors, so a failed scope cannot defer a write until after rollback. Successful
scopes preserve their read cursors. Because `scopedSqliteRows.next()` re-attaches
a cursor to the *current* scope on every step, an **enclosing** cursor advanced
inside a failed nested scope is invalidated with it: a consumer must not resume
an outer cursor after a nested scope threw. SQLite requires pending write statements to
finish before a savepoint can be released or the outer transaction committed.
See [ADR-0021](../decisions/0021-recover-local-worktree-mutations-with-an-undo-journal.md).

An observation lease is the documented exception: it commits on its own
connection, so a nested failure does not undo it. The database and `DiskDrive`
share one `RecoveryCoordinator` as their mutation scope. Disk
changes are backed up before application, and the committed SQLite recovery
generation decides rollback or roll-forward after a crash or uncertain commit.
The lock, SQLite files, undo generations, and traversal spills stay outside the
worktree.

`transactionSync()` rejects a returned thenable at runtime, rolls back, and
poisons the adapter before the continuation can publish in autocommit mode.
Observation revisions are leased through an independent SQLite transaction so
an outer Git rollback cannot make a lease reusable.

Coupled Git operations compare opaque mutation-scope identity before their first
database, drive, or network publication and recheck at central drive-writing
seams. Git-only forms remain valid without a writable drive scope: cached
removal, non-hard reset, and dry-run clean do not require the check.

A returned `Promise` does not by itself make an operation concurrent. `clone`,
`fetch`, `push`, `pull`, and content
operations that hydrate promised blobs await after they have opened repository
state. No guarded repository, index, or worktree publication phase holds the
local mutation guard across `await`; a later guarded phase reacquires it and
repeats its durable authorization checks. Fetch generations and namespaces,
pack-stream checkpoints, and similar async ownership instead use their own
transactions, epochs, CAS, or leases.

All other public Git methods finish their core mutation synchronously before
their async wrapper returns. They can run while an asynchronous owner is paused,
but they cannot interleave inside another local transaction. See
[ADR-0006](../decisions/0006-own-local-git-mutations-with-sqlite-transactions.md).

## Outcomes

The conformance suite uses these outcomes:

- **`coexist`** — both owners complete because their durable writes are
  disjoint or commute.
- **`stale-reject`** — the delayed owner detects changed expected state before
  its conflicting publication. Safe completed work, such as a complete fetched
  pack, remains available.
- **`active-reject`** — an existing operation journal rejects a public caller
  before network work or another integration starts.
- **`root-restart`** — a foreground mutation advances the maintenance root
  epoch, or changes the sources an ordinary complete read sees and advances the
  repository source generation. Maintenance discards stale traversal results and
  restarts the same run on either axis.
- **`busy/fenced`** — an exact durable owner excludes a competing claimant
  without blocking unrelated repository work.
- **`unfenced`** — a durable checkpoint has no expected-state or ownership
  guard for the named overlap. It is a current limitation, not a supported
  interleaving outcome.

## Durable boundaries

| Owner | Durable checkpoints |
|---|---|
| `clone` | Repository creation and routing; fetch pack and shallow state; ref/HEAD/config publication; initial index and worktree materialization. |
| `fetch` | Advertisement followed by a durable namespace generation and exact tracking/tag/shallow snapshot; pending pack reservation and streamed checkpoints; complete pack; atomic tracking/tag/prune/shallow publication. |
| `push` | Tracking-derived lease snapshot; discovery and per-destination lease comparison; local OID snapshot; remote receive-pack side effect; configured-remote tracking publication. |
| `pull` | HEAD, upstream, and strategy snapshot; all fetch checkpoints; snapshot revalidation; synchronous merge publication or captured-OID rebase journal and final branch CAS. |
| `maintenance` | Run allocation; root pages; mark pages; loose pages; pack pages; finish or rollover. Each call is synchronous. |
| promised blob hydration | Pinned promisor discovery; exact non-thin pack ingest; atomic physical publication and promise removal; synchronous operation retry. |

Pack data and index checkpoints are durable but invisible to object reads until
the pack becomes complete. Commit projections use pack-owned
`git_pack_commit_staging` rows during ingest. The final publication transaction
audits complete membership, promotes those rows into `git_commits` while
preserving existing projections, and clears staging before the lifecycle
callback and lease release. A failure rolls these steps back together. Pending
discard and reclaim remove staging through the pack's cascading ownership;
ordinary commit and graph reads never consult staging. See
[ADR-0022](../decisions/0022-stage-pack-commit-projections-until-publication.md).

Ref, HEAD, reflog, checkout, operation-journal, and
individual maintenance transitions publish through synchronous database
transactions. An operation plan and its anchors are immutable after creation;
replay changes only bounded mutable transition state. Its legal transition
predicates and branch publication CAS are concurrency checks, not read-time row
authentication.

Clone reserves its destination as a provisional repository with a renewable
five-minute lease, owned by its repository id. The root blocks traversal into a
parent repository but is absent from ordinary lookup and public store opens. A
live same-root clone gets `EBUSY`; exact expiry lets a cold retry remove only the
abandoned tracked state and allocate new identities. `AUTOINCREMENT` never
reuses a committed repository or checkout id, so a fenced owner cannot match
its replacement. Network and pack checkpoints compare the local expiry; only a due renewal enters the mutation guard and validates the
durable owner. Readiness publication independently checks ownership and expiry.
A fenced owner gets `ESTALE` and cannot publish or
discard its replacement. Readiness publishes only after refs, configuration,
index, and initial worktree materialization are complete. The fallback
materializer rejects existing target-path collisions, then changes its index and
SQLite worktree in one transaction, so a failed write cannot leave an unindexed
clone path. Unrelated untracked paths remain outside cleanup ownership.

Ordinary pack leases last five minutes and renew only near half-life, so source
chunking does not add one SQL statement per chunk. Every async resumption checks
the local expiry before its next durable write; after takeover, the old owner
cannot write or publish. Pack IDs are monotonic across reclaim and deletion, so
a stale cache key cannot refer to replacement bytes.

Fetch allocates a repository-wide generation after discovery and records it as
the latest owner for every overlapping remote-tracking prefix. Publication
requires that generation, the namespace revision, and the exact tracking-ref
snapshot to remain current. Generic tracking mutations advance the revision,
including cross-store ABA changes. A stale owner gets `ESTALEFETCH` before any
ref or shallow mutation, while its complete pack remains readable. Disjoint
tracking namespaces commute unless they select a conflicting global tag or
both carry shallow deltas. Tags compare only the names the fetch actually
publishes; an identical concurrent winner is idempotent, while a different
target rejects the whole publication. On retry, an existing local tag is part
of the new snapshot, so auto-follow skips it and tracking publication can
proceed. Shallow boundaries are repository-wide,
so their authoritative discovery snapshot and durable revision serialize
otherwise disjoint depth fetches. Tracking refs, prune, remote HEAD, selected
tags, and shallow deltas commit in one transaction. A retry after a lost result
is a no-op and does not allocate new reflog ordinals. A depth retry whose
boundary was not published renegotiates shallow state even when the prior pack
already made the advertised tip complete.

Relative deepening and unshallow use the same shallow-revision CAS. Their
proposed boundary is authenticated before publication, and an aborted or stale
owner moves neither refs nor shallow rows. A successful retry negotiates from
the last published boundary even when an earlier attempt left a complete,
unreachable pack.

Both fetch modes validate the selected graph synchronously after the final
await, inside the existing publication guard. Commit and tree metadata walks
cover every selected root and annotated-tag target, including unmaterialized
branches. Required-object and promise checks use fixed metadata batches.
Declared shallow boundaries stop parent traversal only; gitlinks and durable
missing-blob promises are terminal exceptions. No asynchronous gap separates
this check from ref publication, so maintenance cannot delete a reused object
between validation and publication.

Pack entries use RFC 1950 zlib streams. Both native and incremental inflation
reject gzip and raw DEFLATE wrappers; incremental readers retain exact output
size and consumed-length checks.

Ingest hashes slices of at least 20 bytes without concatenating the checksum
tail; shorter slices use a join of at most 39 bytes. Retained tail and row bytes
remain owned. Full blobs above the explicit cache-entry limit stream through
hashing without a full output target. Other buffered entries reuse a prefix
decoder when the available compressed window is at least their declared
output size. Incomplete results and smaller windows use exact incremental
inflation. That selection is a heuristic, not proof of a compressed boundary.
Complete-input packed reads reuse one bounded prefix decoder per pack reader,
with exact output and input-consumption checks. This avoids native memory that
waits for a GC: decoder state in info mode, and large outputs without it on the
pinned workerd ([backlog 106](../backlog/106-reduce-the-workerd-clone-external-memory.md)).
Stored-entry reads remain incremental. The ingest
push boundary and complete-input decoder wrap failures as `ECORRUPT`, with reader
access outside those catches. Incremental stored-entry error handling is separate.

Packed resolution retains the active decoded chain value, requested outputs and
the bounded object cache. It releases other decoded intermediates as the chain
advances. Shared intermediates outside the cache can be inflated again.
Discovery-time cache entries evicted before consumption are loaded again from
their stored source.

`git_pack_entries` authenticates every physical entry of each pack, including
duplicate OIDs. The canonical read location is the complete entry with the
lowest `(pack_id, offset)`, derived through one shared SQL fragment
([ADR-0031](../decisions/0031-derive-the-canonical-pack-copy-from-pack-entries.md)).
A tree OID has one projection in `git_tree_sources`, shared by every loose and
packed copy. Pack ingest writes no tree projection
([ADR-0030](../decisions/0030-project-trees-on-demand.md)); a reader or a loose
write creates it, and every physical occurrence still passes object
authentication. A loose write of a tree that is already projected writes no
entries. A sweep transaction that deletes storage first deletes the projection
of every tree its run did not mark, so a projection never names a subtree
without a row.
Deleting the last loose row (a trigger) or the last pack entry (`PackDeletion`,
including pending-pack reclaim) deletes the projection.
Packs are self-contained: every delta names its base by offset inside its own
pack. Fetch never requests `thin-pack`. Ingest stores a REF delta with the offset
of the in-pack entry that carries its base OID and rejects a base outside the pack
with `ECORRUPT`. It carries each entry's chain depth while deferred deltas drain
and rejects a chain longer than 4,095 edges, Git's `pack-objects` limit, with
`ECORRUPT`. A read takes the
canonical row's pack and follows base offsets within it, so an older canonical
owner never redirects a chain into another pack. Parsing requires every entry to be indexed exactly once at a strictly ordered
offset, and publication requires the published entry count to match the parsed
count. Deleting a complete copy makes the next complete entry canonical without
promotion writes. A pending pack with its own copy still publishes successfully
when an earlier complete copy is deleted during ingest.
No surviving chain can lose its base to a deletion, so deletion checks no
dependency. Neither publication nor deletion re-hashes stored objects.
Page and read sizes shape the work, but accumulated pages or projected reads do
not reject it.
Ingest and cold reads share the 48 MiB logical base/instructions/target limit;
the separate rounded chunk-allocation guard also applies.

The `packs` phase classifies and sweeps in one pass. It examines at most one
bounded page per call and deletes at most one pack. Its durable cursor records
the last examined pack, and one pass over the packs completes the phase: a
deletion only moves derived canonical ownership to later packs, so no earlier
verdict changes. A pack holds a marked OID only when it contains that OID's
canonical entry; a redundant later pack can be swept.
Cold reopen preserves the cursor; root-epoch restart and phase exit clear it.
Candidate analysis uses SQLite metadata, including the actual canonical fallback
order, without loading object payloads.

A run carries a second drift axis beside the root epoch: the repository source
generation, recorded in `git_maintenance_runs.observed_source_generation`. Pack
publication, loose writes, loose deletion, and every complete-pack deletion
advance `git_repositories.source_generation` inside their own transaction.
Pending-only reclamation does not, because no complete read can see it.
A maintenance step that changes sources adopts its own bump as the last statement
of that step's transaction, so it never restarts itself. Adoption is safe only
because the mutation-guard transaction serializes the drift check with the page:
no foreign bump can land between them. Drift from a foreign writer resets
discovery to `roots` before any further destruction.

Promise rows do not become maintenance roots. A missing blob reached through a
tree is a valid terminal leaf only while the same repository owns its promise.
Loose or complete-pack publication removes fulfilled promises and advances the
maintenance root epoch in the same transaction. The next maintenance action
restarts discovery so newly physical leaves cannot inherit an absent mark.
Publication without fulfillment leaves the epoch unchanged; an interrupted pack
leaves every promise intact. A mutable
`remote.<name>.url` must still match the pinned promisor URL before discovery.

## Current compatibility matrix

This matrix is organized by shared durable seam. It avoids duplicating every
public method that reaches the same synchronous transaction.

| Durable seam | Owners | Current behavior |
|---|---|---|
| Repository route and readiness | `clone` × clone/public calls | One exact provisional owner hides partial state while its root remains a traversal barrier. An active same-root clone gets `EBUSY`; exact-expiry cold retry replaces only the abandoned owner, and a fenced owner gets `ESTALE`. Different roots `coexist`. Ready publication follows complete refs, index, and worktree; fallback target collisions get `EEXIST`, and fallback index/worktree writes are atomic. |
| Ordinary pack ownership | `clone`/`fetch` × `clone`/`fetch` | One durable generation lease fences ordinary ingest per repository. An unexpired competitor gets `EBUSY`; expiry fences the old owner with `ESTALE`, reclaims only its pending pack, and allocates a never-reused pack ID. Unrelated local work still `coexist`s. |
| Maintenance pack ownership | `maintenance` × pack owners | Maintenance owns no pack. It sweeps complete packs using derived canonical ownership and restarts discovery on a foreign source-generation change. Pending packs remain owned by ingest. Deleting an earlier complete copy does not prevent a self-contained pending copy from publishing. |
| Tracking refs, tags, prune, and shallow boundaries | `fetch`/`pull` × fetch/local mutation | The latest discovery fences each overlapping tracking namespace. Same-namespace drift and tracking ABA `stale-reject`; complete fetched objects remain. Disjoint namespaces `coexist` when selected global tags and shallow state do not conflict. Selected tags use exact CAS with an idempotent same-target winner. Repository-wide shallow deltas use a durable revision, so the first valid publisher wins and the loser retries. Local branches, index changes, and journals `coexist`. |
| Remote push leases and CAS | `push` × push/remote writer | Every explicit or pre-discovery tracking-derived lease is compared with discovery before hydration or pack planning. Any mismatch is `ESTALELEASE` with no receive-pack POST. A matching lease does not imply force. The discovered OID remains the wire CAS and produces `stale-reject` for a later remote writer. Before POST, confirmed cancellation is `EABORTED`; after invocation, every failure that leaves remote status unconfirmed is `EPUSHUNCERTAIN`. 401 responses and known-local pack failures retain their safe classifications. |
| Local push tracking ref | configured `push` × fetch/push | Push snapshots the raw tracking ref and its exact durable revision before POST. A fetch observation advances only exact revision rows inside its tracking prefix. After confirmed success push publishes the targets `report-status` confirmed, without a second discovery, and only when the exact pre-POST snapshot is unchanged. A no-op branch target sends no pack, so its stored metadata must name a local commit. Any later relevant fetch or push observation wins, including same-OID ABA; an idempotent push advances the exact revision and relevant namespace revisions to fence older owners. Explicit-URL push does not publish a local tracking ref. |
| Pull snapshot | `pull` × HEAD/upstream/journal/index/worktree mutation | Changed HEAD, upstream configuration, or strategy produces `stale-reject` after fetched state is retained. An active journal at invocation produces `active-reject`; pull rechecks state after fetch. Pull-rebase journals capture the fetched OID rather than a moving tracking ref. Overlapping staged or dirty paths reject integration; unrelated changes `coexist` with merge pull but rebase still requires its clean-worktree baseline. |
| Local refs, index, worktree, and operation journals | paused async owner × synchronous local call, or public mutation re-entry | Disjoint state normally `coexist`s. Each synchronous public mutation owns one outer transaction; same-stack public re-entry rejects with `EREENTRANT` before state changes. Ref and journal transitions publish atomically. Journal plans are immutable, and each replay step conditionally advances O(1) journal rows plus its bounded conflict snapshot. Interrupted add, path reset, and full index replacement may expose a valid page prefix; cold retry deterministically converges. Active merge, cherry-pick, revert, and rebase journals reject competing operation starts, preserve exact recovery state on stale branch CAS, and remain recoverable after reopen. A pull-created completed rebase journal survives final branch CAS failure and retries against its original branch OID. |
| Maintenance roots | `maintenance` × root mutation | Refs, index, checkout lifecycle, shallow state, commits, operation journals, and restarting the grace period of an unreachable object advance the root epoch and produce `root-restart`. Each source is decoded from one bounded keyset page, including operation-root pages; epoch drift restarts before destructive work. Read-only work and config-only changes `coexist`. |
| Concurrent maintenance | `maintenance` × maintenance | Each synchronous step holds the repository mutation guard, publishes its cursor and counters atomically, and releases ownership before returning. A later call continues the durable run. Cold reopen needs no pending-pack settlement; foreign root or source drift restarts discovery before destruction. |

One live `Workspace` models one Durable Object isolate. Two simultaneously live
`Workspace` facades over the same storage would conflict with the platform's
eviction boundary: the second facade is used only as a cold replacement, after
the old asynchronous owner can no longer resume.

## Network cancellation

### Bare server requests

Receive-pack owns one provisional incoming pack. Its final transaction checks
old OIDs, effective symbolic destinations, namespace conflicts and the current
checkout `HEAD` chains. It publishes the accepted ref subset with the complete
pack. Failure before that transaction exposes neither its pack nor its refs;
failure after commit never retracts them. Cleanup names the exact pending pack
and generation and cannot delete another request's published pack.

Upload-pack retains the accepted wanted and proven common roots before yielding.
Discovery itself owns nothing: a stale want that is no longer exposed fails.
After acceptance, ref movement does not change the selected object closure.
SQL-backed planning and output pages never keep a cursor or transaction across
an await. Physical object sources are reacquired after storage changes.

Cancellation releases upload ownership, including before the first iterator
read. An expired owner cannot resume; maintenance explicitly releases its roots
and advances the root epoch before reclaiming scratch rows. Expired roots remain
GC roots until that release, so advancing the clock cannot silently invalidate
a sweep snapshot. See
[ADR-0033](../decisions/0033-retain-transfer-roots-until-explicit-release.md).

`tests/server/concurrency.test.ts` exercises receive/receive, upload/receive,
upload/GC, checkout attachment and restart around publication with deterministic
barriers and cold ref/object checks. `receive-symbolic.test.ts` adds checkout
chain protection and effective-destination collisions. Actual-workerd native
interoperability and persisted alarm scheduling live in `workerd.test.ts`.
The [server reference](git-server.md) defines its protocol and alias policy.

### Outbound client requests

Clone, fetch, pull, and push propagate one `AbortSignal` through discovery,
authentication retry, transfer, and their cooperative synchronous phases.
Clone and fetch check cancellation immediately before synchronous local
publication. Once that publication starts it runs to completion and the call
returns success. Before that point, `EABORTED` exposes no provisional clone,
new ref, shallow boundary, or incomplete readable pack.

Pull cancellation before fetch publication has the same `EABORTED` boundary.
After fetch publication, each local merge or rebase attempt runs synchronously
to completion; cancellation does not roll back the fetched refs or interrupt a
journal transaction. On a partial clone an attempt that needs promised blobs
rolls back and hydrates them before the next attempt. Cancellation during that
hydration is `EABORTED`: the fetched refs stay published and nothing is
integrated.

Push distinguishes remote certainty from local tracking. Before receive-pack
POST invocation, cancellation is `EABORTED`. After invocation, cancellation,
transport loss, non-401 HTTP failure, malformed response, or invalid or
incomplete `report-status` is `EPUSHUNCERTAIN` because the remote side effect
may have happened. Known-local pack generation and authentication failures keep
their own codes. A 401 rejects the attempt before the remote consumes it, so it is
safe to authenticate and retry once, and cancellation before that retry remains
`EABORTED`. Complete status fixes the remote outcome, and the synchronous local
tracking publication that follows reports a failure only as the `tracking`
member of that confirmed `PushResult`. A cancelled POST is never replayed.

## Direct witness map

Every supported matrix row has a deterministic witness. Test names below are
part of the qualification contract; a renamed or replaced test must preserve
the named schedule, cold checks, and bounds.

Statement figures in focused tests are coarse regression alarms. Representative
SQL and returned-row cost lives in `bench/`, where at most 1,000 statements is a
target. A target miss is optimization evidence, not a runtime refusal or a
reason to invalidate an otherwise correct durable outcome.

| Durable seam | Direct evidence | Cold and cost evidence |
|---|---|---|
| Repository route and readiness | [`concurrency-clone.test.ts`](../../tests/concurrency-clone.test.ts): “fences the real clone flow at every durable publication checkpoint”, “keeps reservation, complete pack, refs, and worktree private until the ready CAS”, and exact-expiry/collision/identity witnesses. | The real-flow witness replaces the evicted owner with a fresh `Workspace`; clone statement and composed-memory cost are measured separately. |
| Ordinary pack ownership | [`concurrency-pack.test.ts`](../../tests/concurrency-pack.test.ts): same-store overlap, separate-store active rejection, failed-owner retry, exact-expiry takeover, and duplicate/canonical ownership witnesses. | Reopened stores prove readable winner and fallback objects; pack statement and composed-memory cost are measured separately. |
| Provisional commit projections | [`pack-projection-publication.test.ts`](../../tests/pack-projection-publication.test.ts): real Smart HTTP fetch pauses after staging; same/second handles cannot read pending-only commit or graph results, and live leases prevent reclaim. [`concurrency-pack.test.ts`](../../tests/concurrency-pack.test.ts) covers duplicate small and oversized commits, expiry, and publication/release/discard rollback. | Abort, cold reopen, reclaim, and retry preserve refs/HEAD and publish readable complete history; staging is empty after publication or cleanup. |
| Maintenance and pending packs | [`concurrency-pack.test.ts`](../../tests/concurrency-pack.test.ts): successful publication after deleting an earlier complete copy; [`maintenance-qualification.test.ts`](../../tests/maintenance-qualification.test.ts): a pending fetch pack survives classification and sweep; [`maintenance.test.ts`](../../tests/maintenance.test.ts): reachable loose objects stay loose and readable across full runs and a cold reopen. | Cold reopen tests read every retained object; the maintenance benchmark reports statement-target status and process-memory evidence. |
| Tracking refs, tags, prune, and shallow boundaries | [`concurrency-fetch.test.ts`](../../tests/concurrency-fetch.test.ts): both same-remote orders, prune, local tracking ABA, response loss, disjoint namespaces, selected tags, and both shallow orders. | Every terminal schedule reopens and runs the shared repository oracle. [`store.test.ts`](../../tests/store.test.ts) exercises 9,329 tracking refs and the real memory/input bounds; `fetch.publication` owns representative query cost. |
| Remote push leases, CAS, and local tracking | [`concurrency-network.test.ts`](../../tests/concurrency-network.test.ts): both push/fetch orders, same-OID fetch ABA, a buffered push losing to a post-snapshot fetch, a no-op push fencing an older fetch, both same-ref push orders, lease snapshots and remote races, and preservation of HEAD/index/journal/maintenance state; [`push.test.ts`](../../tests/push.test.ts): one discovery per confirmed push, rejection, response loss, abort certainty, leases, delete, no-op, and explicit URL; [`network-safety.test.ts`](../../tests/network-safety.test.ts): integrated real-backend abort/retry deepening and stale/fresh multi-ref leases. | Every concurrency schedule cold-reopens through the shared oracle; [`store.test.ts`](../../tests/store.test.ts) directly proves exact revision creation, prefix-scoped fetch observations, idempotent fencing, historical narrow/broad disjointness, maximal namespaces, and token ownership. `transport.push` measures configured and no-op push query cost without reserving a statement currency. |
| Pull snapshot | [`concurrency-network.test.ts`](../../tests/concurrency-network.test.ts): merge/rebase overlapping staged/dirty rejection and merge unrelated negative control; [`pull.test.ts`](../../tests/pull.test.ts): HEAD, branch OID, upstream, strategy, cancellation, captured target, and pull-created final-CAS recovery. | Concurrency schedules retain the fetch then cold-reopen through the shared oracle. The fetched pack and synchronous merge/rebase integration use the pack, checkout, journal, and branch-CAS publication bounds. |
| Local refs, index, worktree, and journals | [`concurrency-operations.test.ts`](../../tests/concurrency-operations.test.ts): every directed active merge/cherry-pick/revert cell, same-client/second-client/CLI/scratch/low-level re-entry, guard retention after a caught rejection, rollback, and stale branch CAS; [`operation-state.test.ts`](../../tests/operation-state.test.ts): immutable journal transitions and recovery. | Every schedule runs the shared oracle after reopen; merge, replay, rebase, and ref benchmark rows own representative query cost, including linear N/2N rebase transition rows. |
| Maintenance roots | [`maintenance-roots.test.ts`](../../tests/maintenance-roots.test.ts): every public root mutation shape and one-projection source pages; [`maintenance-qualification.test.ts`](../../tests/maintenance-qualification.test.ts): index, journal, commit, and fetch drift; [`concurrency-maintenance.test.ts`](../../tests/concurrency-maintenance.test.ts): push, exact ref, and sibling checkout drift. | Each principal concurrent schedule ends with cold `cat-file` and `status`; [`maintenance-cost.test.ts`](../../tests/maintenance-cost.test.ts) supplies the large-input memory envelope and the maintenance benchmark owns query cost. |
| Concurrent maintenance | [`concurrency-maintenance.test.ts`](../../tests/concurrency-maintenance.test.ts): “reaches finish cold at every durable boundary without restarting”, root drift and source drift schedules. | Each resumed call opens a fresh `Workspace`; [`maintenance-sweep-continuation.test.ts`](../../tests/maintenance-sweep-continuation.test.ts) checks bounded cold pages and one-pass sweep completion. |

The implementation seams are
[`network.ts`](../../packages/git/src/ops/network/network.ts),
[`push.ts`](../../packages/git/src/ops/push/push.ts),
[`pull.ts`](../../packages/git/src/ops/network/pull.ts),
[`maintenance.ts`](../../packages/git/src/ops/repository/maintenance.ts), and
[`packs.ts`](../../packages/git/src/store/pack/packs.ts), with durable ownership in the
[`store/`](../../packages/git/src/store/) families.

## Deterministic test model

Tests expose real boundaries with named promise barriers and SQL-state
predicates. A buffered transport barrier may retain a discovery or
receive-pack payload only up to 960 KiB, leaving 64 KiB helper headroom below
1 MiB; pack bodies remain streamed. `awaitBarrierEntry` races entry against
owner settlement without timers, so an operation that misses or fails before a
checkpoint reports the original failure instead of hanging. Tests run both
completion orders for async-owner pairs. An async owner paired with a
synchronous operation uses pause, synchronous mutation, and resume plus a
sequential control.

A cold reopen constructs a new workspace and database graph over the same
`DurableObjectStorageLike`. Sleeps, randomized scheduling, timing assertions,
and in-memory state shared with the discarded workspace are not conformance
evidence.

The shared
[`interleaving.ts`](../../tests/helpers/interleaving.ts) harness provides the
barriers and completion-order runner. The
[`repository-invariants.ts`](../../tests/helpers/repository-invariants.ts)
helper reopens fresh handles over the same storage and validates readable refs,
non-gitlink index objects, tracker rows, operation journals, and maintenance
state. Its static payload reads admit at most 512 KiB per ref or baseline object
and 32 MiB in total, with 1,024-OID metadata pages. Schedule-specific tests add
worktree, larger-object, and exact-owner assertions at the boundary they
control.

## Repository invariants

Every supported outcome must preserve these invariants after the schedule and
after a cold reopen:

- Every visible direct ref resolves to a readable object, and every symbolic
  ref resolves or is deliberately unborn.
- Every non-gitlink index OID resolves.
- A complete index tracker baseline and its dirty journal describe the current
  index/worktree relationship; an unavailable tracker is never treated as a
  valid cache hit.
- An active operation journal has an immutable plan accepted at creation,
  bounded mutable transition state, and a documented continue, skip, or abort
  path. Ordinary reads decode trusted rows; only a newly introduced result is
  authenticated.
- Pending pack objects remain invisible and cleanup removes only an abandoned
  exact owner. Pack ingest writes no tree projection; a reader or a loose
  write creates it, and deletion of the last copy removes it.
- Maintenance state is resumable, and a stale root snapshot never authorizes
  deletion of a newer root.
- Statement cost is observable in benchmarks against the at-most-1,000 target;
  a miss does not change the durable outcome or authorize a runtime refusal.
- Each public call remains subject to the fixed batch, cache, queue, format, and
  structural result caps at the seams it crosses.

The qualification record and direct witness map are maintained in the archived
[concurrency and restart sprint](../archive/sprint-2026-08-27-concurrency-and-restart-conformance.md).
