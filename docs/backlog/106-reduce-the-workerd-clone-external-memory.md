---
id: 106
title: Reduce the workerd clone's external memory
blocked-by: []
---

# 106 — Reduce the workerd clone's external memory

**Summary.** The Next.js clone on workerd holds 4.5–7.7× its pack in V8 external
memory. That memory counts against the isolate, so it decides whether the clone
can fit the production 128 MB limit. Effort: M to attribute, unknown to fix.

## Problem

The Next.js fixture's pack is 42 MiB. During the workerd clone, the peak V8
external memory (ArrayBuffer backing stores and external strings) is far larger:

| Measured at | Runs | Peak V8 external, MiB | Peak V8 used + external, MiB | Non-V8 residue added, MiB |
| --- | ---: | --- | --- | --- |
| `2b2002c` harness (WU3, 1,012 statements) | 3 + 1 review | 187.5–227.2; review run 325.0 | 219.1–279.2; review run 355.9 | 191.1–243.7; review run 245.7 |
| `555ee0d` (WU4, 898 statements) | 5 | 195.1–315.2 | 225.6–363.3 | 203.0–272.7 |
| `b7a5118` (closure, 898 statements) | 3 | 204.7–276.5 | 231.9–315.0 | 188.3–246.9 |

All runs: `cpu-lease run -n 2`, cgroup `memory.max` = `max` (no limit),
`workerd` 1.20260820.1. The V8 values come from V8's GC trace, so their peaks
are lower bounds ([ADR-0026](../decisions/0026-gate-the-workerd-clone-on-a-v8-regression-limit.md)).

The non-V8 residue is process RSS after a forced GC minus V8 committed and
external memory at that GC. It is SQLite, allocator and runtime memory that the
clone leaves behind. File-backed memory stays near 47 MiB, so it is not the
SQLite page cache of the database file.

The harness gates this number only as a regression limit at today's level. No
measurement says whether the clone fits the production isolate.

## Attributed so far

- **Native zlib state from `inflateSync({ info: true })`.** workerd serves the
  `info` path through a stream object whose native zlib state is freed only by
  a major GC, and reports that state as external memory.
  - A workerd microbenchmark of 200k 300-byte streams left 1.8 GB external
    after GC. The same calls without `info` left 1.8 MB.
  - Pack ingest now decodes through one reused decoder
    (`PrefixInflater`, `2768f53`). The full-history clone's peak V8 used +
    external fell from 731 MB to 376–549 MB. The depth-1 peak is 247–304 MB.
- **Packed reads.** `96a71ae` replaces the complete-input read path's native
  `info` decoder with a reused `PrefixInflater`, preserving exact output size
  and consumed-input validation. `6df678c` also selects exact compressed SQL
  ranges for sparse cache misses. These changes were qualified against the
  bare server workload; they do not remeasure the Next.js live-set gate below.

## Native inflate for packed reads: measured, not adopted

Packed reads know the compressed length of an entry, so they could call
`inflateSync` without `info`. The reused pako decoder (`PrefixInflater`) stays,
because native output piles up on the workerd version this repo pins.

**Method.** A scratch worker inflated packed entries in one synchronous request,
in a fresh local workerd per run, at `59ec5d1`. External memory is the highest
value the V8 GC trace reported during the run and includes 33 MiB of test data.
RSS is the added peak. RSS decides the large-entry rows, because a run without
a GC leaves no trace sample.

The 300-byte streams are 1,000 generated texts. The other inputs are the
30,753 entries of the Next.js fixture's pack with at most 1 MiB of compressed
data. Only 428 of them inflate to 16–64 KiB (12 MiB in total) and 169 to 64 KiB
or more (58 MiB in total), so the counts below repeat them: the 7,500 inflates
are about 44 passes over the same 169 entries, far more than one read of that
pack.

| workerd | Case | Runs | pako (today) | Native with `info` | Native without `info` |
| --- | --- | ---: | --- | --- | --- |
| 1.20260820.1 (pinned) | 200k inflates of 300 B, external | 3 | 39 MiB | 1,684 MiB | 37 MiB |
| 1.20260820.1 (pinned) | 92k inflates, all sizes, external | 3 | 78 MiB | 977 MiB | 124 MiB |
| 1.20260820.1 (pinned) | 40k inflates to 16–64 KiB, external | 1 | 67 MiB | — | 391 MiB |
| 1.20260820.1 (pinned) | 2,500 inflates to ≥64 KiB, RSS | 3 | 28 MiB | — | 838 MiB, no GC |
| 1.20260820.1 (pinned) | 7,500 inflates to ≥64 KiB, RSS | 1 | 42 MiB | — | 2,629 MiB, no GC |
| 1.20261229.1 | 7,500 inflates to ≥64 KiB, external | 1 | 36 MiB | — | 37 MiB |

**Why it piles up.** There are two separate causes:

- With `info`, the native zlib state lives in a stream object until V8 collects
  that object. Closing the stream does not free it.
- Without `info`, the state is freed on return, but the discarded outputs wait
  for a GC. From 64 KiB up no GC ran, so every output stayed until the
  synchronous request ended. At 16–64 KiB GCs ran, but too rarely to keep the
  peak low. A forced GC afterwards freed the outputs, so this is uncollected
  garbage, not a leak. Why V8 does not start a GC is not established.
  The 300-byte microbenchmark above could not show this.

On 1.20261229.1 neither grows without bound, although `info` still peaked at
80 MiB on the mixed entries. One run per version puts the `info` change
between 1.20261007.1 and 1.20261010.1, and the large-output change between
1.20261115.1 and 1.20261120.1.

**What it would gain.** Median of three runs, mean time per entry over the 92k
mixed entries:

| Decoder | 1.20260820.1 | 1.20261229.1 | Refuses trailing input |
| --- | ---: | ---: | --- |
| pako (today) | 27.8 µs | 26.2 µs | yes |
| Native without `info` | 11.1 µs | 15.2 µs | no |
| Native, output's Adler-32 first found in the last 4 input bytes | 15.5 µs | 19.7 µs | yes; pako decides when the check fails |
| Native twice, the second time without the last byte¹ | 30.6 µs | 38.1 µs | yes |
| One reused native stream | 9.9 µs | 9.0 µs | yes |

¹ From a separate series, where pako took 28.5 and 24.8 µs.

The last column comes from a small probe with one trailing byte and with a
second stream, not from the repository's tests.

- A prototype without the trailing-input check cut a cold read of every object
  in the Next.js pack from about 1.7 s to 1.1 s. Depth-1 clone CPU went from
  8.72 to 8.53 s with overlapping ranges, so a clone gains nothing measurable.
- The same prototype did not raise the clone's memory on the pinned workerd:
  the peak V8 used + external was 169 MiB (161–171) with pako and 171 MiB
  (160–196) with native, three runs each. That peak is a lower bound and can
  miss garbage that no GC saw. The decision therefore rests on the risk of many
  large reads in one request, not on an observed clone regression.
- The reused stream kept memory near pako's (97 MiB external on the mixed
  entries, 33 MiB RSS on 7,500 large inflates). It needs the undocumented
  `node:zlib` fields `_handle` and `_writeState`.

**Not tested: production.** Every number is from local workerd. Neither the
workerd version in production nor its behaviour there was checked, nor whether
the 128 MB limit would be reached before a GC.

**Before a retry**, all of these must hold:

1. The pinned and the oldest supported workerd are at least 1.20261120.1.
2. A Worker in production survives thousands of large native inflates in one
   request.
3. Trailing input is still refused (`tests/pack-complete-input-inflate.test.ts`)
   without spending the gain.
4. Packed reads are clearly faster and the live set below does not grow.
   Measure entries of 64 KiB and more, and measure during the run, not only after a
   forced GC.

## Live set (heap probe, `25d6c6e`)

The gate's peak adds heap used *before* a GC, so it counts garbage. A probe
measured the live set instead.

- **Method.** `bench:workerd:nextjs -- --live-set` forces three `gc()` calls
  every N SQL statements and logs a marker (ADR-0026). The GC trace after the third call
  gives live used + external. One `gc()` is not enough: it leaves ArrayBuffers
  that wait for concurrent sweeping in the backing-store counter. At one
  depth-1 point, one call reported 54 MiB and three calls 22 MiB. A heap
  snapshot at the same point found 23.6 MiB.
- **Snapshots** came from a scratch probe. workerd dispatches CDP only while
  the isolate is idle, and `HeapProfiler.collectGarbage` never answers. A
  `debugger;` statement before chosen statements pauses the isolate, and the
  probe takes the snapshot from the paused loop.

| Clone | Live peak, MiB | Where | Rest of the clone, MiB |
| --- | ---: | --- | ---: |
| depth 1 (GC every statement) | 28.3 | checkout `fs_chunks` writes | 20–28 |
| full history `blob:none` (GC every 2 statements) | 99.4 | delta resolution, statements ~750–1200 | 21–51 |

Owners at the full-history peak (snapshot at statement 896, 100.5 MiB):

| Owner | Retained, MiB |
| --- | ---: |
| `ChunkPool.#free` (pack ingest) | 46.9 |
| `PackReferenceCollector.#keys` | 20.0 |
| `ByteLru` (object and pack-row caches) | 14.4 |
| Worker bundle source string | 4.1 |
| `ExpectedPackMembership`, `PackDeltaDepths` | 4.2 |

- **Fixed: chunk footprint of retained delta bases.** Delta resolution
  budgets retained bases by logical length (`PACK_BLOB_BATCH_TARGET_BYTES`,
  4 MiB), but a chunked base holds whole 64 KiB chunks. At the chunk
  high-water mark, 863 small bases held 1.5 MiB of data in 54 MiB of chunks.
  `ChunkPool` keeps its free list until `dispose()`, so the mark stayed live.
  Bases below one chunk are now kept as exact copies. The chunk high-water
  mark fell from 54 to 1.9 MiB, and the full-history live peak fell from 99.4
  to 55.0 MiB. Statements are unchanged.
- The probe is a lower bound between markers. Memory that lives only inside
  one statement-free stretch is not sampled.

## Approach / acceptance

1. ~~Attribute the owners per phase.~~ Done for the live set; see above.
2. Reduce the owners that the attribution names. The chunk footprint is
   fixed; `PackReferenceCollector` power-of-two growth (about 6 MiB) and the
   cache budgets (a CPU and SQL tradeoff) remain.
3. Decide whether a production Durable Object probe is needed to answer the
   128 MB question. Local workerd has no isolate limiter.

Witness: the maximum live-set peak of three leased
`cpu-lease run -n 2 --no-smt -- npm run bench:workerd:nextjs -- --live-set`
runs falls below today's level (28.4 MiB at depth 1, 55.1 MiB in full
history at `a42ffaa`) for the history the change targets. The oracle is
unchanged, and `memory.max` and the commit are recorded. Lower
`LIVE_SET_LIMIT_BYTES` in `bench/workerd/run.ts` to the new level in the same
change.

## Touch points

`packages/git/src/store/pack/ingest/`, `packages/git/src/ops/checkout/`,
`packages/do/src/fs/store/initial-write/`, `bench/workerd/`.

<!-- Origin: sprint-2026-09-28-memory-and-cost WU3 attribution and the WU4 escalation. -->
