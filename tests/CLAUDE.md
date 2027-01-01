# tests

Vitest under plain Node. `tests/helpers/storage.ts` backs
`DurableObjectStorageLike` with `node:sqlite`, so the whole stack runs without
a Worker — Workers' DO SQL surface is a subset of it. Nested `transactionSync`
uses savepoints, as workerd does; the double is more permissive in two respects:
it has no notion of workerd's critical-error abort, and it keeps SQLite's own
limits where workerd lowers them (5 terms in a compound SELECT, 100 bindings).

```
helpers/db.ts        TestDatabase — use for store tests, no Workspace needed
helpers/storage.ts   node:sqlite DurableObjectStorageLike
helpers/git.ts       fixtures built by the real git binary
helpers/git-parity.ts upstream behavioural scenarios through Git and kompjutr
helpers/http-backend.ts real Smart HTTP through `git http-backend`
helpers/parity.ts    differential harness for grep and rg
helpers/workspace.ts full runtime under test
helpers/e2e.ts       journey harness: a step DSL played against both sides
e2e/                 whole-workflow journeys built on it
helpers/differential/ random op sequences: generator, two-sided world, shrinker
differential/        the bounded seed set and the shrunk regression scenarios
fs/conformance/      the dofs suite, ported; MIT, keep the file headers
shell/               parse, plan, bounds, cost, parity, session
conformance/         nightly BusyBox and Oils suites, fetched; not in `npm test`
```

## Correctness is differential, not asserted

Do not write an expectation from your own reading of a spec when a real
implementation can be asked instead.

- **Git behaviour** — pack layout, tree hashing, the wire protocol — is checked
  against the `git` binary through `helpers/git.ts`. Its fixtures pin
  `GIT_*_DATE` and identity so hashes are reproducible; do not introduce a
  fixture with a floating timestamp.
- **Upstream Git scenarios** name the pinned `git.git` test they adapt and run
  through `helpers/git-parity.ts`. Compare only public repository state; never
  copy GPL test code or assert `.git` storage layout.
- **`grep` and `rg`** run the same corpus through the installed binaries and
  demand the same bytes back (`helpers/parity.ts`). Two dimensions are
  controlled rather than compared: `LC_ALL=C`, and `--no-ignore` with an empty
  `RIPGREP_CONFIG_PATH`. `rg --sort path` compares ordered; GNU grep has no
  equivalent, so its recursive cases compare as sets —
  `agree(parity, { ordered: false })`. That the shell's own order is sorted is
  asserted separately, as a property of the shell. The `rg` oracle is
  ripgrep 15 (CI pins 15.1.0); distro rg 14 reports different `--json`
  summary statistics, so `rg-json.test.ts` fails against it.
- **Filesystem behaviour** is checked by the ported conformance suite against
  POSIX/Node semantics.

A generated search (a fuzz script, a reviewer's probe) runs the real binary on the
real disk. Always give it an explicit path inside the test tree, and check that the
path still resolves inside it: a random `..`, `cd`, link or absolute operand
otherwise searches the machine.

If a parity test fails, the shell is wrong until proven otherwise. Never relax
an assertion to make it pass, and never weaken the controlled dimensions.

## Journeys — the layer above one operation

`tests/e2e/` covers what per-operation tests cannot: a defect that only appears
when two correct operations meet. A journey is a list of steps; the harness
(`helpers/e2e.ts`) plays each one against kompjutr *and* the `git` binary and
compares the whole public repository state afterwards — refs, index, porcelain
v2 text, worktree bytes and modes, the log, and which integration is pending.

- **A journey asserts nothing about Git that it could ask Git instead.** Never
  transcribe expected conflict markers or porcelain rows; they are compared.
- **Each side owns a private bare origin**, kompjutr's served over Smart HTTP.
  Colleague work goes in through a `peer` step, which runs on both sides.
- `reopen` rebuilds the `Workspace` over the same storage — a Durable Object
  eviction, and a no-op for git, which is the point.
- One comparison is deliberately narrowed: while a rebase is pending, HEAD, the
  branch, the log and porcelain v2's HEAD-derived mode and OID are not
  compared, because Git detaches onto the new base while kompjutr leaves the
  branch at its original OID. Everything else still is. **Do not widen it** —
  reach for `runLocal` and an explicit assertion only where Git has no
  equivalent at all, and say so in a comment.

## Differential — the layer above journeys

`tests/differential/` generates random op sequences (`helpers/differential/`)
and plays each op on a kompjutr composition and on the `git` binary,
comparing outcome, refs, HEAD, the staged index (`ls-files -s`), worktree bytes
and modes, porcelain v2 status, the pending operation, branch upstreams, and
origin refs after every op. A failing seed is shrunk by delta debugging to the
smallest sequence that still diverges the same way, and printed as a scenario.
Every seed and regression plays twice: on the local Unix composition, and on the
Durable Object one, the only one with an index tracker and so with sparse paths.

- Two dimensions are controlled on the git side: `LC_ALL=C`, and
  `merge.renames=false`, because kompjutr's integrations detect no renames
  (`docs/reference/git-support.md`, `git merge`).
- Some ops are modeled rather than run verbatim. `pull` checks the upstream
  before it fetches (kompjutr's documented order), then merges it as
  `pull --no-rebase` does. `mergeContinue` is `commit -m` guarded by a pending
  merge. `mv` is a rename on disk plus `add <from> <to>` on both sides, not
  `git mv`.
- The rebase narrowing above applies here too, and nothing else is narrowed.
- A shrunk repro lands with its fix as a scenario in
  `differential/regressions-<topic>.test.ts`, replayed through `expectAgreement`.
- `helpers/differential/known.ts` lists the divergences that are understood
  but not fixed: intentional differences, each documented where the behaviour
  is, and open defects, each leaving the list with its fix. An entry names the
  op and preconditions it explains and every field it may make differ; keep it
  that narrow, or it hides the next divergence.
- A known divergence ends its seed early; the CI set fails when it plays less
  than its coverage floor of ops. Raise the floor as entries leave.
- The CI seed set is fixed. Explore further with
  `KOMPJUTR_DIFF_SEEDS=2000 KOMPJUTR_DIFF_STEPS=80 npx vitest run tests/differential/random.test.ts`;
  `KOMPJUTR_DIFF_FIRST_SEED` moves the window, `KOMPJUTR_DIFF_REPORT=<file>`
  collects one JSON line per diverging seed.

## Conformance — third-party suites, ratcheted

`tests/conformance/run.ts` fetches BusyBox (GPLv2) and Oils (Apache-2.0) at the
commits pinned in `sources.ts` into a scratch directory and runs them against
the shell; `.github/workflows/conformance.yml` runs it nightly and on PRs
that touch `packages/` or the harness. Nothing from either suite is committed, and the harness is our own code:
never copy, vendor, or adapt their files into the repository.

- A case counts only where the host oracles agree: BusyBox applet cases that
  both host BusyBox and host GNU/uutils pass, `ash_test` scripts that both
  BusyBox ash and bash pass, and Oils bodies where bash exits 0. kompjutr must
  then match stdout (and, for Oils, exit 0; for `ash_test`, merged stderr).
- `baseline.json` lists the case ids that pass. A run fails when one of them
  fails now or is no longer eligible, and when a suite has no eligible case, so
  a broken host cannot pass by making everything ineligible. A change that
  makes more cases pass rewrites the file with `--write-baseline` (or commits
  the CI artifact for that suite); `--allow-drop` accepts a drop deliberately.
- The baseline is measured in the CI image (ubuntu:25.10, an unprivileged
  user, no UTF-8 locale). Another host may disagree on a few cases; take the
  numbers from the job's artifact, not from a local run.
- Fix a failing case the differential way: ask the real binary, not the
  suite's expected text.

## Rules

- Prefer `TestDatabase` over a full `Workspace` when the subject is a store or
  a stream — it is faster and the failure points at the right layer.
- Test Smart HTTP success paths against `helpers/http-backend.ts`. Reserve mocks
  for malformed frames and transport failures that real Git cannot produce.
- Exact zero- or one-statement assertions must prove a named semantic query
  shape. Vitest may use a coarse `<1,000` operation-cost alarm, but representative
  SQL and returned-row cost belongs in `bench/`. A target miss is optimization
  evidence; it never authorizes a runtime refusal.
- Wall-clock assertions are opt-in through `KOMPJUTR_TIMING_GATE=1` and
  `helpers/timing.ts`; no script sets it. Gate the assertion, never the work.
- Agent PTYs must set `GIT_EDITOR=true GIT_SEQUENCE_EDITOR=true` for the full
  suite. Real-Git rebase continuations otherwise wait for an editor.
- Timeouts are 60 s for tests and hooks. A test needing more is measuring the
  wrong thing.
- `@cloudflare/computer` is a test-only fixture and independent oracle; no
  source file may import it. Vitest inlines it and aliases its
  `cloudflare:workers` import to a stub.
