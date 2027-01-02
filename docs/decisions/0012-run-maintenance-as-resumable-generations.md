---
id: 0012
title: Run maintenance as resumable generations
status: accepted
date: 2026-08-27
---

# 0012 — Run maintenance as resumable generations

## Context

Reachability spans refs, checkouts, retained reflogs, indexes, shallow
boundaries, and active operation journals. A large repository cannot snapshot,
mark, and sweep that state inside one bounded Durable Object invocation.

Maintenance also competes with normal repository mutations. A long write lock
would make foreground Git operations unavailable, while sweeping against a stale
root set could delete authoritative data.

## Decision

We run one durable maintenance generation per repository. Each public
`maintenance()` call synchronously advances one bounded phase and persists its
keyset cursor, marks, exact shallow snapshot, and counters. A cold reopen
resumes the same run without caller-owned tokens.

Root-changing mutations increment a repository epoch in their own transaction.
Maintenance records the observed epoch, restarts root discovery when it drifts,
and rechecks the epoch before every destructive transaction. Normal Git
mutations stay available; sustained churn may delay collection safely.

A run records **two** identities, not one: the root epoch and the repository
source generation ([ADR-0025](0025-scope-paged-read-metadata-and-linearize-maintenance-expansion.md)).
It restarts on either. A maintenance step that changes sources adopts its own
bump as the last statement of that step's transaction, so a run can never
restart itself; only a foreign writer's bump survives the comparison.

Fulfilling a promised blob also advances that epoch atomically with physical
publication and promise removal. A previous mark may have omitted the absent
leaf even though its tree remains reachable. Promise rows themselves are not
roots, so fulfilled blobs with no surviving references remain collectible.

An object, or a wholly unreachable complete pack, becomes a candidate only after
a complete stable mark. Collection starts 14 days after its first unreachable
observation, and retained reflog expiry happens before that clock starts. There
is no zero-grace public option.

An old object is kept while a recent one names it, as Git does. A recent object is
an unreachable one that has no candidate record yet, or whose grace has not
elapsed; in a pack, every object of a recent pack is. A new commit may name a
parent that has been unreachable for months, and a maintenance run may come before
the ref does. So when the `mark` phase has marked everything reachable and the run
has something to delete, it queues the recent objects page by page and walks from
them too. These marks are told apart by one source bit. They block deletion, but
they withdraw no candidate record and do not count as reachable, so an old object
goes in the same run as the last recent object that named it. Nothing may point at
a recent object, so missing or malformed content below one ends the walk there
instead of failing the run.

Recent and old are decided by the time the run started, in both the walk and the
sweep. Otherwise an object could turn old between them. Restarting an object's
grace adds a root, so it bumps the root epoch.

A commit or tag that is written again while only a pack holds it gets a loose copy.
Its pack may also hold a reachable object, and then the pack has no age, so nothing
else would record that the object is recent.

A store an older version wrote may hold a sweep whose mark phase had no such walk.
The first open restarts it, and records that in `git_meta`.

Maintenance does not repack. Reachable loose objects stay loose: every loose
object is already zlib-deflated at write, so a full-object pack would save no
bytes and cost more statements to read. Garbage collection deletes unreachable
loose objects and wholly unreachable packs; it does not evacuate live objects
from mixed packs.

A run moves through five phases: `roots`, `mark`, `loose`, `packs`, and
`finish`. The `loose` and `packs` phases each classify and sweep in the same
page: one query selects rows whose candidate record is wrong or whose grace has
elapsed, and the page nominates, withdraws, or deletes each one. A nomination
records the current time, so it is never eligible in the page that wrote it.
Loose objects go first. Packs are self-contained, so no pack depends on a loose
object or on another pack.

The `packs` phase is one monotone pass. It persists its last examined pack ID in
the phase-specific cursor. Each call examines one bounded page and deletes at
most one pack; the pass then continues after that pack. A deletion only
moves derived canonical ownership to later packs, so it never changes a verdict
the pass already made, and an exhausted pass completes the phase. Epoch restart and
phase exit clear the cursor.

## Consequences

- Each invocation has bounded pages and candidate checks, and every durable
  boundary is restartable. A pack candidate needs no dependency analysis.
- Foreground writes never wait for a repository-wide maintenance lock.
- Root churn can repeat bounded marking work but cannot make a stale mark safe
  for deletion. Source churn — loose writes, pack publication, pack and loose
  deletion — now does the same, on the second identity.
- `nextEligibleAt` tells a scheduler when grace is the only remaining work.
- Loose storage is not delta-compressed. A repository that writes many
  revisions of large files locally stores each revision whole until a future
  delta-producing compaction exists.
- No maintenance step owns a pack, so ordinary ingest's pending-pack cleanup
  and pack sweeping need no maintenance exclusions.
- A run with something to delete also walks the recent garbage. A run without it
  pays one query.
- An unreachable object in a mixed pack has no age of its own. It keeps nothing
  outside its pack unless a recent object names it.
- Mixed packs can retain unreachable objects until a later compaction design.

## Alternatives considered

- **Hold a write lock through the whole run.** Predictable cost, but it blocks
  normal repository work across multiple invocations.
- **Sweep immediately after one mark.** Gives deleted history no recovery margin
  beyond reflog retention and amplifies any clock or classification defect.
- **Restart the grace of everything a new commit names, when it is written.** It
  covers one caller at a time, and each new one can forget it. A parent needs its
  whole history walked inside the commit: 10.8 s and 2,453 statements for 8,000
  commits.
- **Rewrite mixed packs in the first collector.** Combines pack compaction and
  source switching into one larger destructive mechanism.
- **Repack reachable loose objects into full-object packs.** Measured on a
  30-commit source-file fixture: once loose objects are always deflated, the
  pack stores the same bytes (329 KB vs 328 KB) while `cat-file` costs 18% more
  statements. The repack phase also needed durable batch ownership, an
  asynchronous pack stream, and pins in ingest and sweep. Removed in the
  2026-09-23 simplification sprint.
