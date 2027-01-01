# bench

Standalone benchmark harness. `run.ts` spawns one child per scenario, optionally
inside a cgroup with a hard memory limit, and writes to `bench/results/`.

```bash
npm run bench          # every scenario
npm run bench:macro    # macro-packed, macro-loose
npm run bench:nextjs   # the Next.js workflow
npm run bench:statements -- --check  # SQL/row regression gate with tolerance
npm run bench:statements -- --check --nextjs <path>  # also gate a Next.js result
npm run bench:clone-storage  # SQLite bytes a clone costs, and where they go
npm run bench:memory         # cgroup-backed bounded-memory evidence under cpu-lease
npm run bench:memory -- --runtime-check  # focused lease/cgroup wiring witness
npm run bench:workerd:engine -- medium  # every Git command in a Durable Object
npm run bench:workerd:engine:report -- <before.jsonl> <after.jsonl>
npm run bench:workerd:nextjs # clone in a SQLite Durable Object; V8 regression gate
npm run bench:workerd:nextjs -- --history=full  # full-history blob:none clone
npm run bench:workerd:nextjs -- --live-set      # gate the sampled live set
```

Scenarios: `synthetic.ts` isolates one variable at a time; `macro` replays the
reference experiment against real repositories; `shell` measures the command
surface; `nextjs-workflow.ts` runs clone through a 100-file commit and push,
then rebases that commit onto a new `main` commit;
`clone-storage.ts` sizes the database a clone leaves behind, against real git.
`workerd/run.ts` clones Next.js at depth 1 by default. `--history=full` clones
the whole upstream history with `filter: blob:none` from a bare clone cached at
`bench/.fixtures/nextjs-history.git`, verifies a clean worktree, and reports
the V8 peak without gating it. `workerd/engine/` runs every Git command of the
client API in one Durable Object, on a small, medium or large fixture with 200
generated commits. After an unmeasured warm-up round, rounds go cold, warm, warm,
cold; a cold command runs in a just evicted object and includes reopening the
workspace. It reports billed rows, SQL, wall time seen from outside, V8 peak,
added RSS, HTTP requests and database size, gates nothing, and ends with native
Git building every expected commit itself and comparing it with the pushed one.
The report refuses two runs of different size, rounds, workerd or memory limit.
`--profile=<dir>` also writes a CPU profile per
command; its times are not comparable. `--live-set` forces three GCs every statement
(every two in full history) and gates the highest live heap + external memory
for either history; the forced GCs make its wall time and organic peak
report-only. A run takes minutes.
`statements.ts` checks correctness and frozen SQL/row baselines for operations
whose runtime query barriers were removed, and for the sparse fast paths
(`status.sparse-*`, `staging.add-selected`, `worktree.list`). It reports whether
each row meets the at-most-1,000-statement target. A target miss alone does not
fail `--check` and never licenses a runtime refusal. Missing rows, invalid end
states, non-linear scaling rows, any statement rise, and rows read above
`baseline × 1.10 + 16` fail. A drop passes and prints a "rebaseline available"
note. The thresholds live in `statement-gate.ts`.
Next.js references are report-only unless `--nextjs <path>` names a result.
`memory.ts` exercises streamed operations above retired cumulative byte limits.
Its SQL target is report-only; semantic, CPU-lease, and cgroup
validation failures are hard failures. The runner reserves its own CPU lease.
The <100 MiB process target is reset `VmHWM` minus its same-run baseline. The
independent 512 MiB cgroup cap includes SQLite page cache and is only a hard
runaway witness; raw cgroup totals are never presented as process memory.
Fixtures are `express`, `tailwind`, `vue`, `eslint`, `prettier`, `nextjs`
(218 → 24,252 files). `bench/results/` and `bench/.fixtures/` are gitignored.

## The number that matters

`commit` must not exhaust isolate memory at 985 tracked files. That ceiling —
not raw speed — is why the index is rows instead of one binary blob. The
current native snapshot is in `docs/reference/benchmark-current.md`; original targets and
legacy comparisons are under `docs/archive/benchmarks/`.

## Measurement rules — violating these produces a confident wrong number

1. **Wall time reported from inside a Worker is not a duration.** Cloudflare
   advances timers only at an I/O boundary, so a Durable Object cannot time
   synchronous SQLite work. Statement counts and rows read are the primary
   metrics. Wall time is meaningful only from local runs.
2. **Statement counts are deterministic; rows read are stable to about three
   significant figures.** Report both. Never round rows up into a claim.
3. **Small fixtures mislead.** Batching and read-ahead have a fixed cost a tiny
   tree cannot amortise — an apparent rows *regression* at 79 and 535 files
   disappears at 9,329. YOU MUST NOT headline a small-fixture number.
4. **`paths` bounds the checkout, not the fetch.** A subtree clone still
   downloads every blob, so a subtree fixture measures the whole pack.
5. **Compare like with like.** Never compare across filesystem modes or across
   object layouts and call the difference a result.
6. A `vitest-pool-workers` run needs a `compatibility_date` the bundled
   `workerd` supports. A date set to "today" makes the benchmark unrunnable.
7. **A memory peak depends on the cgroup `memory.max`.** The same Next.js clone
   adds about 125–155 MiB under a 1 GiB cap and about 245 MiB without one.
   Record the cap with every memory number, and compare only numbers taken under
   the same cap.
8. **Local workerd RSS does not measure the isolate limit.** Local workerd has no
   isolate memory limiter, and its RSS holds SQLite, allocator and runtime
   memory. `bench:workerd:nextjs` reports RSS only. It gates peak V8 used +
   external memory from the GC trace between two forced GCs, a lower bound,
   against a regression limit at today's level (ADR-0026). `--live-set` gates
   the live set instead: memory that survives three forced GCs. External memory
   holds every `Uint8Array` and counts against the isolate. A pass is not proof
   that the production 128 MB limit is satisfied.
9. The Next.js push phase must create a fresh remote branch. Setup and teardown
   delete `bench-work`, so a no-op push cannot masquerade as a measurement.
10. The Smart HTTP origin is an `http` server in the benchmark process. A child
   spawned with `execFileSync` — real `git`, for a baseline — blocks the event
   loop and deadlocks against it. Spawn asynchronously and await the exit.

Benchmark numbers taken on a loaded machine are noise. Reserve CPU before a run
and say in the write-up how it was reserved.
