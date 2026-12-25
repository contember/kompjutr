# kompjutr docs — index

The map of everything under `docs/`. Read [`CLAUDE.md`](CLAUDE.md) for the rules.
When sources disagree, precedence is: invariants/hard-rules → active sprint →
decisions → reference → archive.

## Folders

- [`reference/`](reference/README.md) — how the system works now.
- [`ideas/`](ideas/README.md) — proposals, no commitment.
- [`decisions/`](decisions/README.md) — living ADRs (the *why*).
- [`backlog/`](backlog/README.md) — decided work, not yet scheduled.
- [`sprints/`](sprints/README.md) — active thematic work-plans.
- [`specs/`](specs/README.md) — accepted pre-build and frozen specs.
- [`archive/`](archive/README.md) — shipped sprints + reference-worthy records.

## Active sprints

None.

## Specs

- [`specs/scoped-packages-and-local-runtime.md`](specs/scoped-packages-and-local-runtime.md)
  — accepted package graph, DOFS integration, disk drive, and local recovery
  contract.
- [`specs/trusted-domain-architecture.md`](specs/trusted-domain-architecture.md)
  — trust-model and Git-layering record; its old package layout is superseded by
  the scoped-package specification above.
- [`specs/budget-targets-evidence-ledger.md`](specs/budget-targets-evidence-ledger.md)
  — accepted statement-barrier and byte-limit evidence incorporated by the
  archived budget-targets sprint.

## What's hot

<!-- hand-maintained, keep short: the few things actually in motion + what's next.
       If everything is "hot", nothing is. -->
- [Git Smart HTTP server](archive/sprint-2026-10-13-git-smart-http-server.md)
  shipped: bare clone/fetch/push, explicit checkouts, 8,435 passing tests and
  four local runtime/fixture benchmarks. Large production capacity remains
  unqualified; see [the measurements](reference/benchmark-server.md) and
  [follow-up 123](backlog/123-qualify-large-git-server-production-capacity.md).
- [One OID index for pack objects](archive/sprint-2026-10-09-one-oid-index.md)
  shipped: canonical copies derived from physical entries (ADR-0031), median
  paired full-history clone saving 8.231 s and 52.70 MB; 8,304 tests pass.
- [Fast fresh clone](archive/sprint-2026-10-07-fast-fresh-clone.md) shipped:
  per-pack connectivity at ingest (ADR-0029) and trees projected on demand
  (ADR-0030). Next.js full-history clone 179.5 s → 74.5 s, database
  1.28 GB → 472 MB, one-commit incremental fetch 28 s → 3.2 s. A follow-up
  pass closed backlog 120: 52.8–53.0 s and a full-history V8 peak of
  376–549 MB. Next: backlog 119 (slice the clone under the request CPU limit).
- [Full-history performance](archive/sprint-2026-10-07-full-history-performance.md)
  shipped: Next.js full-history clone 428.8 s → 197.0 s (native git 17–19 s),
  −80 % statements; tracker-driven `git add`. Next: the
  [fast fresh clone](archive/sprint-2026-10-07-fast-fresh-clone.md) sprint (shipped).
- [Simplification](archive/sprint-2026-09-23-simplification.md) shipped: −14 %
  Git source, 61 → 46 tables, self-contained packs, `STRICT` schema, rebase at
  any size. Next: the [backlog plan](backlog/README.md#sprint-plan).
- [Correctness and layering](archive/sprint-2026-09-28-correctness-and-layering.md)
  shipped: ref text rejects a trailing lone surrogate, the import-graph witness
  enforces Git peer and DO domain rules again, and status pruning uses prefix
  lookups (4× faster in the measured case). Next: the
  [backlog plan](backlog/README.md#sprint-plan).
- [Memory and cost](archive/sprint-2026-09-28-memory-and-cost.md) shipped:
  sparse selected add meets <100 MiB (after the closure review's allocation fixes;
  75.4 MiB at most over ten runs), the Next.js clone runs 898 statements, the
  rebase phase reads 830,418 rows instead of 1,145,713, and checkout keeps only
  real payload limits and count caps. The workerd clone has a V8 regression limit
  (ADR-0026). Next: the [backlog plan](backlog/README.md#sprint-plan), 108 first.
- [Shell surface expansion](archive/sprint-2026-09-28-shell-surface-expansion.md)
  shipped: compound syntax, substitution, assignments, and new text, file, and
  system commands, including clean-room `patch`, `jq`, and `awk`, all under the
  parity gate (ADR-0027). Next: backlog 113, then the CPU bound decision in 111.
- The 2026-09-28 backlog triage cut the backlog from 16 to 8 items and deleted
  stale and look-alike cleanup items; two with no failure behind them moved
  to [`ideas/`](ideas/README.md).
- The ignored-untracked overwrite parity gap is fixed for checkout, merge,
  cherry-pick, and rebase, including directory-to-file replacements.
- The 2026-09-24 backlog review deleted items that would re-add excess machinery
  and moved no-caller parity features
  to [`ideas/`](ideas/README.md).
- [Production correctness and memory](archive/sprint-2026-09-10-production-correctness-and-memory.md)
  shipped: cold-readable pack admission, hidden provisional projections, bounded
  packed reads, and integration output lifetime. It consumed backlog 74 and 63
  and ARCH-9/ARCH-8 from 65, and left backlog 83–90 with measured numbers.
- [Statement targets and harnesses](archive/sprint-2026-09-23-statement-targets-and-harnesses.md)
  closed early: harnesses restored, 83/85/88/89 shipped. At the simplification
  closure 87 (1,132 statements) and 90 (1,012) still miss the target.
- [Lifecycle and network integrity](archive/sprint-2026-09-08-lifecycle-and-network-integrity.md)
  is complete: promise-aware maintenance, pack dependency preservation, and final
  fetch connectivity checks. At that closure the default clone met 990 SQL and
  the approved <160 MiB added-peak RSS gate under a 1 GiB cgroup cap; on
  2026-09-24 it runs 1,006 SQL and still meets the gate under the same cap
  ([benchmark-current](reference/benchmark-current.md)).
- Five lockstep `@kompjutr/*` packages now separate shared contracts, generic
  Git, the Durable Object runtime, and a crash-recoverable Unix local runtime.
  The final package-split comparison preserved every operation's SQL/row profile
  and reduced total workflow median time by 5.416%; see the
  [superseded snapshots](archive/benchmarks/benchmark-snapshots-2026-09-10.md).
- Native `blob:none` clone/fetch, durable promises, bounded lazy blob hydration,
  promise-aware maintenance, and pre-push hydration are complete (ADR-0015).
- The 2026-09-08 architecture-review follow-up refined the existing findings;
  of its new items only 79 and 80 survived the 2026-09-24 review.
- Three tranches from the 2026-09-02 Git-in-SQLite architecture review are
  complete: storage/publication safety, Git result and scale correctness, then
  transaction-owned local mutations with trusted ordinary reads. Remaining
  verified review findings shipped with the correctness and layering sprint;
  unverified claims remain in [`ideas`](ideas/git-sqlite-architecture-review-triage.md).
- The completed everyday Git shell sprint made command execution asynchronous,
  added staged diff and history reads, exposed exact local/network operations,
  and composed pull with the restart-safe rebase lifecycle.
- The completed POSIX shell sprint admitted bounded `printf`, `exit`, `1>&2`,
  and named parameter expansion with Bash parity as the standing gate
  (ADR-0019).
- The external consumer integration gate runs outside this public repository.
  On 2026-09-24 its adapter was moved to the scoped `@kompjutr/do` imports with
  no API change, and its workflow, conformance and shell suites passed
  in-process under Bun; it has not run on workerd. Broader production scope is
  re-planned from that real workflow rather than package-local assumptions.

## Key reference

- [`reference/architecture.md`](reference/architecture.md) — domains, shared database kernel, trust model, structural bounds, and concurrency seams.
- [`reference/benchmark-current.md`](reference/benchmark-current.md) — current native benchmark snapshot.
- [`reference/benchmark-server.md`](reference/benchmark-server.md) — bare Smart HTTP server measurements and capacity limits.
- [`reference/concurrency.md`](reference/concurrency.md) — async owners, durable seams, and restart outcomes.
- [`reference/git-support.md`](reference/git-support.md) — what of Git is supported, command by command.
- [`reference/git-server.md`](reference/git-server.md) — bare Smart HTTP hosting and transfer ownership.
- [`reference/oid-encoding-measurement.md`](reference/oid-encoding-measurement.md) — measured TEXT-versus-BLOB OID evidence.
- [`reference/production-probe.md`](reference/production-probe.md) — production Durable Object probe runbook and current witness.
- [`reference/release.md`](reference/release.md) — CI gates and the tag-driven release process.
- [`reference/shell.md`](reference/shell.md) — current shell surface and deliberate limits.

## Decisions

- [0001 — Own the standalone SQLite runtime](decisions/0001-own-the-standalone-sqlite-runtime.md)
- [0002 — Organize source by domain with bottom-up layers](decisions/0002-organize-source-by-domain-with-bottom-up-layers.md)
- [0003 — Split the shared Git store from checkouts](decisions/0003-split-the-shared-git-store-from-checkouts.md)
- [0004 — Trust stored rows and validate at the boundary](decisions/0004-trust-stored-rows-validate-at-the-boundary.md)
- [0005 — Bound real failures and measure cost](decisions/0005-bound-real-failures-and-measure-cost.md)
- [0006 — Own local Git mutations with SQLite transactions](decisions/0006-own-local-git-mutations-with-sqlite-transactions.md)
- [0007 — Require well-formed UTF-8 paths](decisions/0007-require-well-formed-utf8-paths.md)
- [0008 — Enforce SQLite foreign keys at the store boundary](decisions/0008-enforce-sqlite-foreign-keys-at-the-store-boundary.md)
- [0009 — Choose the persisted Git storage formats](decisions/0009-persisted-git-storage-formats.md)
- [0010 — Port xdiff for text merge](decisions/0010-port-xdiff-for-text-merge.md)
- [0011 — Retain bounded deleted-ref history](decisions/0011-retain-bounded-deleted-ref-history.md)
- [0012 — Run maintenance as resumable generations](decisions/0012-run-maintenance-as-resumable-generations.md)
- [0013 — Publish clones through provisional ownership](decisions/0013-publish-clones-through-provisional-ownership.md)
- [0014 — Make an optionless clone complete](decisions/0014-make-an-optionless-clone-complete.md)
- [0015 — Model partial-clone blobs as durable promises](decisions/0015-model-partial-clone-blobs-as-durable-promises.md)
- [0016 — Route Git argv through one asynchronous runner](decisions/0016-route-git-argv-through-one-asynchronous-runner.md)
- [0017 — Commit mutating CLI commands, then truncate their output](decisions/0017-preflight-mutating-cli-output-inside-the-transaction.md)
- [0018 — Compile shell commands to bounded queries](decisions/0018-compile-shell-commands-to-bounded-queries.md)
- [0019 — Admit a bounded POSIX shell surface](decisions/0019-admit-a-bounded-posix-shell-surface.md)
- [0020 — Publish runtime boundaries as scoped packages](decisions/0020-publish-runtime-boundaries-as-scoped-packages.md)
- [0021 — Recover local worktree mutations with an undo journal](decisions/0021-recover-local-worktree-mutations-with-an-undo-journal.md)
- [0022 — Stage pack commit projections until publication](decisions/0022-stage-pack-commit-projections-until-publication.md)
- [0024 — Hold integration plans in a scoped SQL workspace and write output as ordinary objects](decisions/0024-own-integration-output-in-a-scoped-sql-workspace.md)
- [0025 — Bound packed reads by chain depth and restart maintenance on source drift](decisions/0025-scope-paged-read-metadata-and-linearize-maintenance-expansion.md)
- [0026 — Gate the workerd clone on a V8 regression limit](decisions/0026-gate-the-workerd-clone-on-a-v8-regression-limit.md)
- [0027 — Widen the shell to compound syntax and text tools](decisions/0027-widen-the-shell-to-compound-syntax-and-text-tools.md)
- [0028 — Confine mounted views and fail closed](decisions/0028-confine-mounted-views-and-fail-closed.md)
- [0032 — Serve bare repositories with explicit checkouts](decisions/0032-serve-bare-repositories-with-explicit-checkouts.md)
- [0033 — Retain transfer roots until explicit release](decisions/0033-retain-transfer-roots-until-explicit-release.md)
- [0034 — Keep the shell in a directory, not at a path](decisions/0034-keep-the-shell-in-a-directory-not-at-a-path.md)

The set was renumbered on 2026-09-04; [`decisions/README.md`](decisions/README.md#renumbered-on-2026-09-04)
decodes an old number found in `archive/` or `specs/`.

## Historical records

- [Public API correctness](archive/sprint-2026-09-08-public-api-correctness.md)
  — object-byte ownership, local path mutations, and regular-file discovery;
  [final follow-up validation](archive/public-api-correctness-validation-2026-09-08.md)
  records the SQL-savepoint correction and full-suite closure.
- [`archive/sprint-2026-09-07-scoped-packages-and-local-runtime.md`](archive/sprint-2026-09-07-scoped-packages-and-local-runtime.md)
  — five scoped packages, the preserved Durable Object path, and a
  crash-recoverable Unix local composition.
- [`archive/sprint-2026-09-02-trusted-reads-and-linear-journal.md`](archive/sprint-2026-09-02-trusted-reads-and-linear-journal.md)
  — transaction-owned local Git mutations, linear durable operation
  transitions, and trusted plain projections over explicit write premises.
- [`archive/sprint-2026-09-02-git-correctness-and-scale.md`](archive/sprint-2026-09-02-git-correctness-and-scale.md)
  - ordered untracked selection, streamed staging and hashing, live cache
  correctness, bounded reflog headers, and removal of the total tree-object cap.
- [`archive/sprint-2026-08-31-everyday-git-shell.md`](archive/sprint-2026-08-31-everyday-git-shell.md)
  — asynchronous bounded shell execution and exact everyday Git reads,
  mutations, history, network commands, and pull-rebase.
- [`archive/sprint-2026-08-31-shell-posix-surface.md`](archive/sprint-2026-08-31-shell-posix-surface.md)
  — bounded `printf`, `exit`, ordered `1>&2`, and named parameter expansion with
  byte-exact Bash parity.
- [`archive/sprint-2026-08-31-deepening-and-network-safety.md`](archive/sprint-2026-08-31-deepening-and-network-safety.md)
  — relative deepening and unshallow, per-destination push leases, and abortable
  clone, fetch, and push with explicit local and remote certainty boundaries.
- [`archive/sprint-2026-08-30-trusted-store-and-domain-restructure.md`](archive/sprint-2026-08-30-trusted-store-and-domain-restructure.md)
  — trusted stored rows, the deleted memory ledger, the fs/shell/git domain
  restructure over a shared storage kernel, and the finished store split.
- [`archive/sprint-2026-08-29-budget-targets-and-store-split.md`](archive/sprint-2026-08-29-budget-targets-and-store-split.md)
  — measured statement targets, the byte-limit evidence ledger, operation-owned
  memory ceilings, and the store-split start superseded by the restructure
  sprint.
- [`archive/sprint-2026-08-29-shell-run-inputs.md`](archive/sprint-2026-08-29-shell-run-inputs.md)
  — bounded caller stdin, frozen injected-command env and Git identity
  forwarding through one run-owned input lifetime.
- [`archive/sprint-2026-08-28-agent-git-and-file-selection.md`](archive/sprint-2026-08-28-agent-git-and-file-selection.md)
  — a strict synchronous Git argv runner, injectable shell command, and bounded
  tracked plus non-ignored untracked file selection.
- [`archive/sprint-2026-08-28-first-contact-defaults.md`](archive/sprint-2026-08-28-first-contact-defaults.md)
  — complete clone defaults, atomic branch rename, typed remote URLs, and
  bounded tracked `lsFiles()` globs.
- [`archive/sprint-2026-08-28-refspec-transport.md`](archive/sprint-2026-08-28-refspec-transport.md)
  — bounded remote discovery, wildcard mapped fetch, exact atomic publication,
  and structured atomic multi-ref push with tracking reconciliation.
- [`archive/sprint-2026-08-28-snapshot-replay-and-guarded-refs.md`](archive/sprint-2026-08-28-snapshot-replay-and-guarded-refs.md)
  — bounded checkpoint replay, guarded ref publication, revision resolution,
  merge-base, and recursive tree reads.
- [`archive/sprint-2026-08-28-index-and-object-write-plumbing.md`](archive/sprint-2026-08-28-index-and-object-write-plumbing.md)
  — scoped scratch indexes, bounded tree and commit construction, and a public
  snapshot facade that preserves checkout state.
- [`archive/sprint-2026-08-27-concurrency-and-restart-conformance.md`](archive/sprint-2026-08-27-concurrency-and-restart-conformance.md)
  — deterministic async-owner schedules, cold restart qualification, and
  bounded ownership and publication fences.
- [`archive/sprint-2026-08-27-repack-and-garbage-collection.md`](archive/sprint-2026-08-27-repack-and-garbage-collection.md)
  — resumable root marking, bounded loose-object repacking, grace-period
  collection, and crash/concurrency/cost qualification.
- [`archive/sprint-2026-08-27-production-do-probe.md`](archive/sprint-2026-08-27-production-do-probe.md)
  — authenticated production Git lifecycle with isolate and storage resets,
  physical audit, wall time, and platform analytics.
- [`archive/sprint-2026-08-27-worktree-performance-and-budget.md`](archive/sprint-2026-08-27-worktree-performance-and-budget.md)
  — bounded selected-path add, subtree-reusing commit, sparse status and
  checkout acceleration, truthful checkout measurement, and a repeated local
  release-candidate baseline.
- [`archive/sprint-2026-08-26-git-boundary-correctness.md`](archive/sprint-2026-08-26-git-boundary-correctness.md)
  — safe branch deletion, framing-safe and sparse-truthful status,
  file/symlink conflict materialisation, and Git-compatible network defaults.
- [`archive/sprint-2026-08-26-shell-correctness-and-bounds.md`](archive/sprint-2026-08-26-shell-correctness-and-bounds.md)
  — truthful shell lists and commands, set-based filesystem mutations, paged
  discovery, atomic redirects, and one measured retained-memory boundary.
- [`archive/sprint-2026-08-26-multi-checkout-consumer-foundation.md`](archive/sprint-2026-08-26-multi-checkout-consumer-foundation.md)
  — one shared Git store, isolated linked checkouts, bounded consumer reads, and
  one development-only schema baseline.
- [`archive/sprint-2026-08-26-reflogs-and-ref-recovery.md`](archive/sprint-2026-08-26-reflogs-and-ref-recovery.md)
  — transactional bounded ref history, public CAS recovery, fixed retention
  roots, and one development-only Git schema baseline.
- [`archive/sprint-2026-08-26-e2e-journeys.md`](archive/sprint-2026-08-26-e2e-journeys.md)
  — a differential journey harness and six workflow files, plus the six
  divergences from Git they pinned.
- [`archive/sprint-2026-08-26-storage-contracts.md`](archive/sprint-2026-08-26-storage-contracts.md)
  — bounded opaque content identities, source-surrogate tree projections,
  authoritative migration, and derived-row write guards.
- [`archive/sprint-2026-08-25-status-and-rename-correctness.md`](archive/sprint-2026-08-25-status-and-rename-correctness.md)
  — unmerged status truth, native status reports, and bounded exact renames.
- [`archive/sprint-2026-08-25-release-correctness-baseline.md`](archive/sprint-2026-08-25-release-correctness-baseline.md)
  — verified CI and package release gates, explicit SQLite enforcement, measured
  OID storage, and Git-safe mutation defaults.
- [`archive/sprint-2026-08-25-bounded-rebase-sequencer.md`](archive/sprint-2026-08-25-bounded-rebase-sequencer.md)
  — bounded linear rebase with authenticated restart-safe sequencing.
- [`archive/sprint-2026-08-24-cherry-pick-and-revert.md`](archive/sprint-2026-08-24-cherry-pick-and-revert.md)
  — bounded one-commit replay and inversion with restart-safe recovery.
- [`archive/sprint-2026-08-24-complete-pull.md`](archive/sprint-2026-08-24-complete-pull.md)
  — configured-upstream fetch plus safe native and compatibility integration.
- [`archive/sprint-2026-08-24-merge-operation-lifecycle.md`](archive/sprint-2026-08-24-merge-operation-lifecycle.md)
  — complete bounded two-head merge lifecycle for the checked-out branch.
- [`archive/sprint-2026-08-24-three-way-integration-engine.md`](archive/sprint-2026-08-24-three-way-integration-engine.md)
  — bounded pure three-tree integration engine.
- [`archive/plans/`](archive/plans/README.md) — completed and superseded implementation plans.
- [`archive/benchmarks/`](archive/benchmarks/README.md) — pre-standalone benchmark evidence and superseded native snapshots.
