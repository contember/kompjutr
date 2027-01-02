# Git support checklist

What of Git kompjutr implements, command by command, down to the options that
matter.

## How to read this

kompjutr has no external process or general Git command line. Its primary API is
the typed `Git` interface from `@kompjutr/git`. A strict argv runner covers the
agent command subset described below. It never falls back to a binary or admits an unlisted
command.

The tables therefore map the familiar command-line spelling to the option that
provides it. **A flag that is not listed is not supported.** Unsupported typed
input fails with a stable `error.code`; the argv runner returns its frozen
command-specific refusal. Nothing silently degrades.

| Mark | Meaning |
|---|---|
| ✔ | supported |
| ~ | supported with a stated difference from Git |
| ✘ | not supported — fails, or has no equivalent |
| ★ | issued by the [reference workload](#the-reference-workload); it combines with the support mark, so `★ ✘` is a gap that workload runs into |

## The reference workload

The ★ marks come from one concrete consumer: a per-project sandbox hosted by a
Durable Object, in which a coding agent edits a checkout of a GitHub repository.
It is the closest running workload to what kompjutr replaces, so what it issues
is recorded here command by command.

Two callers issue Git, with different needs.

**The orchestrator**, outside the sandbox, owns the repository lifecycle: a
partial clone of the project, one worktree per session on that clone, a
force-pushed branch mirror plus a snapshot of the *uncommitted* worktree after
every agent turn, publish by fast-forward merge into `main`, rebase onto `main`,
discard and restore, and periodic pruning of its own mirror refs. It
authenticates per command with a short-lived token, and keeps state in refs
outside `refs/heads/*` — `refs/checkpoints/<id>`, `refs/backups/<id>/<ts>`,
`refs/recovery/…`.

**The agent**, inside the sandbox, normally runs local Git only: `status --short`,
`add <paths>`, `commit -m`, `log`, `diff`, and conflict resolution during a
rebase (`add <file>`, `rebase --continue`, `rebase --abort`). Network argv uses
only binding-provided authentication and does not inspect environment credentials.

[Reference workload coverage](#reference-workload-coverage) collects what that
workload would need gained, or routed differently.

The native surface supports several isolated session checkouts over one shared
store, bounded divergence against a caller-selected base, offline raw ref reads,
atomic checkpoint transport, remote ref discovery, and `blob:none` partial
clone. A consumer adapter belongs to the consumer repository, not this package.
Local snapshot replay is available without textual patch interchange.

## Strict argv runner

Native `Git` implements
`runCli(input, options?): Promise<GitCliResult>`; `cli(input)` uses the same
asynchronous dispatcher.
`GitCliRunner`, `GitCliInput`, `GitCliResult`, and `GitCliRunOptions` are public
types from `@kompjutr/git`.

The accepted argv grammar is exact:

| Command | Accepted argv |
|---|---|
| `status` | Optionless human status, or one of `--porcelain`, `--porcelain=v1`, `--porcelain=v2`, `--short`, `-s`; optional `-b|--branch` and default pathspecs |
| `rev-parse` | One revision, optionally preceded by `--verify` and `--quiet`, or exactly `--show-toplevel` |
| `branch` | Optionless or `--list`; create as `<name> [<start>]`; delete as `-d|--delete <name>` or `-D <name>`; rename as `-m|--move [<old>] <new>`; exactly `--show-current` |
| `ls-files` | Optional `--cached`, `--others`, and `--exclude-standard` selection plus bounded default pathspecs |
| `diff` | Plain diff with zero, one, or two refs, optional joined `-U<n>`, `--name-only`, `-z`, and optional `-- <default-pathspecs>`; staged diff as `--cached|--staged [<ref>] [-- <default-pathspecs>]` |
| `log` | At most one of `-1`, `-n <count>`, `--max-count=<count>`; at most one of `--oneline`, `--format=<template>`; optional `--first-parent`; then at most one ref or admitted `<a>..<b>` range and optional `-- <literal-paths>...` |
| `show` | `[--first-parent] [<ref>]`; a merge requires `--first-parent` rather than silently choosing a parent. `<rev>:<path>` naming a blob prints its content and one naming a tree prints Git's name listing; a blob that is not UTF-8 fails with `fatal:` and exit 128, because CLI stdout is text. An annotated tag is peeled without printing Git's tag header |
| `rev-list` | Exactly `--count <a>..<b>` |
| `symbolic-ref` | Exactly `--short <ref>` |
| `add` | One or more default pathspecs, optionally with `-f|--force`; or repository-wide `-A|--all` or `-u|--update`, optionally with force; `--` ends option parsing |
| `commit` | Exactly one `-m|--message <message>` or `--message=<message>`, plus optional `-a|--all`, `--amend`, and `--allow-empty` |
| `reset` | `[--mixed|--hard] [<ref>]`, or `[<ref>] -- <default-pathspecs>...` |
| `checkout` | `[-f|--force] <ref>`, `-b <name> [<start>]`, or `<ref> -- <default-pathspecs>...` |
| `switch` | Exactly `<branch>` or `-c <name>` |
| `restore` | `[--source=<ref>] [--] <default-pathspecs>...` |
| `rebase` | Exactly one upstream, `--continue`, `--skip`, or `--abort` |
| `merge` | Exactly `--continue` or `--abort` |
| `init` | `[--bare] [--initial-branch=<name>] [<directory>]` |
| `clone` | `[--depth <n>] [--single-branch\|--no-single-branch] [--no-tags] [--branch <ref>] [--origin <name>] [--filter=blob:none] <http(s)-url> [<directory>]`; `-b` and `-o` aliases are accepted |
| `remote` | Optionless or `-v`; `add <name> <url>`; `remove\|rm <name>`; `get-url <name>`; `set-url <name> <url>` |
| `ls-remote` | `[<remote-or-http(s)-url> [<patterns>...]]` |
| `fetch` | `[--depth <n>\|--deepen <n>\|--unshallow] [--single-branch] [--prune] [--tags\|--no-tags] [--filter=blob:none] [<remote-or-http(s)-url> [<selector>]]`, or one or more full `<src>:<dst>` refspecs; mapped refspecs cannot use legacy selection options |
| `pull` | `[--rebase\|--ff\|--no-ff\|--ff-only] [<remote> [<branch>]]`; rebase and fast-forward options are mutually exclusive |
| `push` | `[--force] [--delete] [--atomic] [--force-with-lease=<ref>[:<expect>]] [--push-option=<text>] [<remote-or-http(s)-url> [<selector-or-full-refspec>...]]` |

Status and ls-files accept default `*`, `?`, bracket-class, and `**` glob
pathspecs. Add, path reset, path checkout, restore, and diff accept the same
default globs; pathspec magic remains unsupported. Log paths remain literals
or directory prefixes. `--exclude-standard`
requires `--others`. Repository-wide add/update modes do not accept path operands, and
`-A|--all` is incompatible with `-u|--update`. `--quiet` is admitted only with
`rev-parse --verify`.

`log` counts are ASCII decimals from 0 through 50,000; `-1` is the only joined
shorthand. Custom log formats accept literal UTF-8 plus `%H`, `%h`, `%P`, `%s`,
`%B`, `%an`, `%ae`, `%at`, `%cn`, `%ce`, `%ct`, `%n`, and `%%`. A log range is
admitted only when the right tip reaches the left OID through a single-parent
chain. Merge, divergent, unrelated, and shallow-boundary ranges fail closed.
Path-selected log compares tree metadata only, never blob content; count applies
to matching commits. `--first-parent` follows only the first-parent chain.
`rev-list --count` retains its bounded two-sided graph semantics and therefore
also handles merge and divergent histories.

Expected command and Git-domain failures are returned as a command-specific
`{ stdout, stderr, exitCode, truncated }` result. Read handlers fail the first
output excess with `E2BIG`; mutating handlers commit and truncate, as described
below. Results are not collapsed into one generic
usage result. For example, unknown `status` and `diff` options exit 129 with
usage on stderr; invalid `log` options and counts exit 128 with a fatal line; an
unknown subcommand exits 1. Commit refusals may report status on
stdout. A successful rebase continuation places the commit summary on stdout
and completion text on stderr. Unexpected implementation errors still throw.

`cwd` is an absolute checkout path and defaults to `/`; the input does not
accept the typed API's `dir` field. Paths resolve from `cwd` and cannot escape the
selected checkout. Status and ls-files render selected paths relative to `cwd`,
including `../` and `./` where Git does. Accepted commands
do not read stdin; a supplied string is validated and ignored. Only
`GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME`, and
`GIT_COMMITTER_EMAIL` affect commit identity. Complete environment identities
win over repository config and the binding default. Unlike Git, a partial
environment identity is not completed field-by-field from config.
Network headers, authentication, and cancellation come from
`GitWorkspaceBinding.cliNetwork` (or `WorkspaceOptions.cliNetwork`). The signal
callback runs once per abortable argv invocation. No credential environment
variable is admitted.

Input limits are 256 argv entries and 1 MiB of argv bytes, 256 environment
entries and 1 MiB of environment key/value bytes, 1 MiB of stdin, 4,096 cwd
bytes, 1 MiB per commit message, and 64 KiB per log format. Default output
ceilings are 16 MiB stdout, 1 MiB stderr, and 16 MiB combined. Run options can
only tighten those ceilings, discard stderr, or provide a log count hint up to
50,000. Plain `diff` scans at most 100,000 worktree source rows, including
untracked rows it must discard, and renders unmerged paths in Git's combined
format. Staged diff merges the selected tree with the ordered stage-0 index,
does not traverse the worktree, and refuses an unmerged index with `EUNMERGED`.
Show patch output reuses the same 16 MiB tree-diff renderer and lazily hydrates
only promised blobs required by the selected parent comparison.
Reads fail the first excess with `E2BIG`. Mutating commands never fail on
output size: the durable outcome remains authoritative, returned bytes fit the
destination, and `truncated` is true.
Scalar worktree metadata reads stay scalar: a 1,001-file plain-diff probe uses
10,019 statements. That is a measured target
miss, not a runtime rejection, and the runner adds no projected-count refusal.

Local mutating commands execute their mutation and format its output inside one
database transaction. `commit -a|--all` performs its tracked-only staging inside
that same outer transaction. An operation or formatting failure rolls back
index, worktree, refs, objects, reflogs, and operation state; expected operation
failures are mapped only after rollback and cache revalidation. After the
transaction commits, the result is cut to the stdout, stderr, and combined
ceilings at a UTF-8 boundary, stdout first, and `truncated` records any loss.
Formatters stream into per-stream truncating buffers, so retained output never
exceeds its ceiling. Each attempt's transaction callback is synchronous. In a
partial clone, a mutation that reads a promised blob rolls back, hydrates the
reported blobs from the promisor remote, and retries; the dispatcher awaits
that hydration between attempts. Each retry fetches one checkout or merge read
batch in one fetch, up to the shared 16,384-blob operation cap (`E2BIG`).
Hydration authenticates through the binding's `promisorHeaders` or
`promisorAuth`, not `cliNetwork`, and `cliNetwork.signal` does not cancel it. A
failed hydration leaves the repository as it was. A promisor fetch failure
(`EFETCHFAIL`, `EHTTP`, `EAUTH`, `EURLSCHEME`, `EPROMISORREMOTE`) returns
`fatal: could not fetch from promisor remote: <message>` with exit 128; other
errors, including the `E2BIG` cap, propagate. Reads (`show`, `diff`,
`rev-parse`) hydrate and report failures the same way.

Network argv follows the same policy. `init`, mutating `remote` forms, clone,
fetch, pull, and push run to completion and return bounded output with
`truncated: true`; `ls-remote`, `remote`, `remote -v`, and `remote get-url` are
reads and may fail with `E2BIG`. `EABORTED`, `EPUSHUNCERTAIN`, confirmed report
status, and tracking reconciliation retain their native meanings; output
truncation never replaces them. A thrown `EPUSHUNCERTAIN` carries its bounded
`GitCliResult` as `error.result`, including the independent `truncated` bit.

## Repository creation

### `git init` — `init()`

| Git | kompjutr | |
|---|---|---|
| exact forms above | strict argv runner | ✔ database-only creation; output truncated after commit |
| `--initial-branch=<name>` | `defaultBranch` (default `main`) | ★ ✔ |
| `--bare` | `bare` | ~ recorded as `core.bare` only; true bare ownership uses `SqliteGitDatabase.createBareRepository()`, not this workspace initializer; see [server reference](git-server.md) |
| working directory, `git -C <dir>` | `dir` (default `/`) | ★ ~ several repositories may share one workspace; `init()` records the checkout in SQLite but does not create `dir` in the filesystem |
| `--template`, `--separate-git-dir`, `--shared` | — | ✘ |

If `dir` did not exist before `init()`, walking the fresh checkout root returns
`ENOENT` until a write or explicit directory creation materialises it. This
database-only creation path is the only one.

### `git clone` — `clone()`

| Git | kompjutr | |
|---|---|---|
| `<url>` | `url` | ★ ✔ `http://` and `https://` only — `ssh://`, `git://` and local paths fail with `EURLSCHEME` |
| `--depth <n>` | `depth` | ✔ omitted or `0` means complete history; a positive safe integer is shallow and implies `singleBranch: true` unless explicitly overridden |
| `--single-branch` / `--no-single-branch` | `singleBranch` | ✔ complete clones default to all branches; a positive safe-integer `depth` defaults to one branch |
| `--no-tags` / `--tags` | `noTags` | ✔ `true` suppresses tags; omitted or `false` uses Git clone coverage — complete for all branches, reachable auto-follow for one branch |
| `--branch <ref>` | `ref` | ★ ✔ |
| `--origin <name>` | `remote` (default `origin`) | ✔ |
| — | `paths` | ✔ check out only these paths (kompjutr extension) |
| auth | `headers`, `onAuth`, `onProgress`, `onMessage` | ★ ✔ a per-command credential helper maps onto `onAuth` |
| cancel | `signal` | ✔ aborts with `EABORTED` before local clone publication begins |
| `--filter=blob:none` | `filter: "blob:none"` | ★ ✔ keeps complete commit/tree history, hydrates selected checkout blobs, and records the rest as durable promises |
| `--bare`, `--mirror`, `--recurse-submodules`, `--reference` | — | ✘ |

Clone sets `remote.<name>.url`, `remote.<name>.fetch`,
`branch.<name>.remote` and `branch.<name>.merge`. A clone that fails leaves no
repository behind. Later lazy reads use binding-level `promisorHeaders` or
`promisorAuth`; changing the configured promisor URL fails with
`EPROMISORREMOTE` instead of fetching from the replacement.

## Working tree and index

### `git worktree` — `worktreeAdd()`, `worktreeList()`, `worktreeRemove()`, `worktreePrune()`

| Git | kompjutr | |
|---|---|---|
| `worktree add <path> <branch>` | `worktreeAdd({ root, target: { kind: "existing-branch", name } })` | ★ ✔ the branch must exist and must not be attached elsewhere |
| `worktree add -b <name> <path> [<start>]` | `target: { kind: "new-branch", name, startPoint? }` | ★ ~ branch creation, checkout state, and filesystem population are atomic, unlike Git's possible leftover branch after a later add failure |
| `worktree add --detach <path> [<start>]` | `target: { kind: "detached", startPoint? }` | ✔ |
| `worktree list` | `worktreeList()` | ★ ~ returns frozen `WorktreeInfo[]` in UTF-8 root order, with each root's state from an lstat-style drive stat: `present`, or `missing` when the root is absent or unreachable (`ENOENT`, `ELOOP`) |
| `worktree remove <path>` | `worktreeRemove({ root })` | ★ ✔ refuses the primary, dirty, or busy checkout |
| `worktree remove --force <path>` | `worktreeRemove({ root, force: true })` | ★ ~ bypasses dirtiness only; a live operation still fails with `EWORKTREEBUSY` |
| `worktree prune` | `worktreePrune()` | ★ ✔ atomically removes every missing non-primary checkout, or none if an eligible checkout is busy |
| `move`, `lock`, `unlock`, `repair` | — | ★ ✘ no `.git/worktrees` administrative layout, pointer files, locks, or root relocation |

Every `dir`-routed Git operation selects the nearest checkout root. Checkouts of
one store share objects, packs, ordinary refs, config, and shallow state while
keeping raw `HEAD`, index, tracker, dirty state, operation state, and `HEAD`
history isolated. Exactly one checkout is primary. A branch attached by exact
raw `ref: refs/heads/*`, including an unborn branch, can belong to only one
checkout; another attachment fails with `EBRANCHINUSE` and has no force bypass.

### `git status` — `status()`, `statusReport()`, `statusStream()`, formatters

| Git | kompjutr | |
|---|---|---|
| `--porcelain=v1` | `formatPorcelainV1(entries, options?)` | ★ ✔ |
| `--porcelain=v2` | `formatPorcelainV2(details, branch?, options?)` | ✔ ordinary, unmerged, untracked, ignored, and optional branch rows |
| `--short` | `formatShort(entries, options?)` | ★ ✔ |
| `core.quotePath` | `statusFormatOptions(repo, overrides?)` | ✔ Git boolean syntax, default `true`; an explicit `quotePath` override wins |
| `-z` (NUL-framed output) | `zeroTerminate: true` | ★ ✔ disables quoting, NUL-terminates every record and branch header, and emits a rename as destination NUL source NUL |
| `-- <paths>` | `GitStatusOptions.paths` | ~ exact path, directory prefix, or default globs; no pathspec magic |
| `--ignored` | `GitStatusOptions.includeIgnored` | ✔ ignored entries use `!!` in v1/short and `!` in v2 |
| `--untracked-files=no\|normal\|all` | `GitStatusOptions.untrackedFiles` | ✔ default `normal`; `no` suppresses untracked and ignored rows, `normal` collapses wholly untracked directories, and `all` lists their files |
| `-b`, `--branch` header | `statusReport({ branch: true })` | ✔ `oid`, `head`, configured upstream, and bounded ahead/behind counts |
| rename detection (`R`) | `GitStatusOptions.renames` | ~ exact OID moves only; defaults on |
| unmerged codes (`U`, `AA`, `DD`) | `StatusDetail.unmerged` | ★ ✔ all seven legal index-stage shapes and porcelain v2 `u` rows |

An untracked entry named `.git` is never listed. `all` lists the other files of a
directory that holds one, where Git names only the directory.

`status()` and `Git.status()` remain array-returning APIs. `statusReport()` and
`Git.statusReport()` add an object result only when callers need branch
metadata. `StatusEntry` uses `" " A M T D ? ! U R`. `T` marks a change between
regular file, symlink, and gitlink; an executable-bit change alone is `M`. An
exact rename row uses the destination as `path`, carries the source as
`originalPath`, and reports
`similarity: 100`. `StatusDetail` adds the modes and OIDs required by ordinary,
unmerged, and rename porcelain v2 rows. Exact detection pairs equal authoritative
blob OIDs within compatible regular-file or symlink mode classes. It honours an
explicit `renames` value before `status.renames`, then defaults on.

In newline mode the formatters use Git's C quoting for control bytes, double
quotes, and backslashes. With `quotePath: true`, they also octal-escape each
non-ASCII UTF-8 byte; `false` leaves valid non-ASCII text raw while still
quoting unsafe ASCII. Porcelain v1 and short also quote leading or trailing
spaces, and quote either side of a rename when it contains the literal ` -> `;
porcelain v2 does not quote a path solely for those conditions. Rename paths
are always processed independently. The formatters and `statusFormatOptions()`
are standalone exports from `@kompjutr/git`, not methods on `Git`.
Formatting fails with `E2BIG` rather
than exceeding its bounded record or output budget.

Git tree names may contain arbitrary non-NUL bytes; kompjutr's path model is
valid UTF-8 only. Invalid UTF-8 in an authoritative tree name fails with
`EUNSUPPORTED` before a loose object is published or a pack becomes readable,
and raw SQL tree-name bytes are validated again during traversal. NUL and
ill-formed UTF-16 are also rejected at the public formatter boundary.

When a path exists in HEAD, has been removed from the index, and still exists
in the working tree — the `rm({ cached: true })` shape — status emits both the
staged deletion and a separate untracked row. The second row follows the same
ignore and `untrackedFiles` rules as any other untracked path: it is omitted by
`no`, collapsed by `normal`, listed individually by `all`, or reported as
ignored when `includeIgnored` requests ignored rows. Status groups ordinary
rows before untracked rows and ignored rows in eager `status()` and
`statusReport()` arrays, and therefore in formatted output, with UTF-8 byte
ordering inside each group. The staged deletion thus precedes the same path's
untracked row; `statusStream()` remains path/window ordered.

A gitlink (`160000`) has an index row with its commit and nothing on disk:
checkout makes no directory for it. Status therefore reports a missing directory
as clean, where Git prints ` D`, never looks inside an existing one, and reports
a file in its place as ` T`. Porcelain v2 prints `S...` for it.

Full status retains at most 30,000 tracked paths and 30,000 tracked directory
prefixes. Visible untracked worktree paths and reported HEAD paths above the
8 KiB index-path limit fail with `E2BIG`; hidden untracked paths do not prevent
ordinary status reporting.

The eager `status()` result is an array and can contain more than 30,000 rows
in `all` and `no` modes; the 30,000 limit applies to the internal snapshot.

Native status, staging, checkout, and commit-tree snapshot fast paths come
from one sparse capability that `createSqliteSparseCapability` builds over the
Git store's SQLite `Database`; `createGit` refuses a capability built over any
other database with `EINVAL`, and that database identity is the only check.
The capability's sources read rows the store wrote, so their results are
trusted like any stored row. A capability not built by
`createSqliteSparseCapability`, or with replaced members, is host code trusted
as-is: wrong results are undefined behavior, like out-of-band table mutation.
Selected-path
projection retains at most 1,000 distinct paths, each with up to four
conflict-stage index rows. Native workspace hydration bounds its 1,000-path
request and retained index rows. Commit-tree
snapshot instead shares one global 1,000-item counter across its materialized
dirty, index, and directory results, and holds at most 32,768 entries of the
affected directories. Overflow makes the fast path unavailable and falls back
without truncating caller-visible results.
An unfiltered eager full status pass can reseal an unavailable tracker or repair
a complete tracker whose conservative dirty set exceeds the sparse window. It
retains only the remaining dirty leaves, so later calls can use sparse status
again. A reseal writes only the marks that differ from the stored ones, so a
repeated status writes nothing. Its optional seed holds at most 50,000 paths. An oversized path or an
excess seed entry disables resealing for that pass without changing the status
result. Filtered calls and the lazy `statusStream()` do not reseal the tracker.

A whole-tree `add()` (`.`, `all`, or tracked-only) over a complete tracker
takes the same sparse candidate window as status: dirty paths plus the
baseline-to-HEAD tree diff. Forced adds, excluded nested repositories, an
unavailable tracker, and window overflow use the full scan. A scratch index that
loads HEAD's tree, adds the whole worktree and writes the result takes the same
window, stores no index rows and rebuilds only the changed directories. It then
checks only the changed entries for missing objects, and the row and entry limits
of `readTree()` and `writeTree()` do not apply. Any other tree or use of the
scratch index stores the rows and uses the full scan. While maintenance counts
down on unreachable objects, loading HEAD's tree restarts the grace period of
those it names.
`add()` never reseals the tracker. Initial checkout and `worktreeAdd()` store each
written file's inode, mtime, and revision in the index, so the first add after them
hashes nothing; any other checkout and the local drive store NULL stat data.

### `git add` — `add()`

The full scan reads at most 50,000 worktree rows, directories included, and
fails with `E2BIG` past that. An ignored directory with no tracked path below it
counts as one row, unless `force` is set; with `trackedOnly` any directory without
tracked paths does, `force` or not. A glob that matches only files in such a directory fails with
`EPATHSPEC`, as in Git.

| Git | kompjutr | |
|---|---|---|
| `<pathspec>...` | `paths` | ★ ~ exact path, directory prefix, or default globs; no `:(exclude)` magic |
| `-A`, `--all` | `all` | ★ ✔ |
| `-u`, `--update` | `trackedOnly` (with `all`) | ✔ stages modifications and deletions of every indexed path, staged-new ones included; the `commit -a` shape |
| `-f`, `--force` | `force` | ★ ✔ stage an ignored path |
| explicitly named ignored path without `--force` | default | ★ ~ succeeds without changing the index, matching isomorphic-git and the Computer contract; the Git CLI fails |
| `-p`, `-i`, `-N`, `--renormalize` | — | ✘ |

A pathspec that matches nothing throws `PathspecNotFoundError`. An ignored path
exists and therefore counts as a match even when it is skipped; `force: true`
stages it. A pathspec with a symlink as a leading directory fails with
`EPATHSPEC` (`is beyond a symbolic link`) before the index changes, as Git does.
So does a path inside a submodule (`is in submodule`); a directory or whole-tree
add skips what lies below a gitlink and keeps the gitlink, also when its
directory is gone or was moved away, where Git stages the removal. To take a
submodule out of the index, use `rm()`.

An entry named `.git` is never staged, as in Git. A directory that holds one, as
a file or with a `HEAD` in it, is another repository unless tracked files lie
below it. An add that selects such a directory, or a new file in it, fails with
`ENESTEDREPO` and changes nothing, `all` and scratch indexes included. Git stages
a submodule link there, and passes over a file named inside it without a word. Git
also checks that the `.git` is valid, and stages the files when it is not, such as
a `gitdir:` that leads nowhere; kompjutr refuses them as well. Ignore the
directory to add the rest; `trackedOnly` and ignored directories do not fail. An
entry below `.git` that an earlier version staged stays tracked until `rm()`.

### `git rm` — `rm()`

| Git | kompjutr | |
|---|---|---|
| `<pathspec>...` | `paths` | ★ ~ exact path, directory prefix, or default globs; no pathspec magic |
| default | `cached: false` (default) | ✔ removes matching index entries and working-tree files |
| `--cached` | `cached: true` | ✔ removes only matching index entries |
| `-f` | `force: true` | ★ ✔ bypasses content safety, not structural, matching, or resource checks |
| `-r` | `recursive: true` | ✔ required when a pathspec selects directory descendants |
| `--ignore-unmatch` | — | ✘ an unmatched pathspec throws `EPATHSPEC` |

Without `force`, remove-and-unstage accepts a missing working-tree file, or a
path whose index matches HEAD and whose working tree matches the index. Cached
removal accepts a path when either the index matches HEAD or the working tree
matches the index. Other staged or working-tree changes throw
`EUNSAFEREMOVE` before mutation. Paths with unmerged index stages are exempt
from content safety and may be removed as conflict resolution.

A directory pathspec without `recursive` throws `EISDIR`. An indexed file that
is a working-tree directory also throws `EISDIR`, even with `force`, but not with
`cached`. One such file refuses the whole call; Git may remove a part. A gitlink
counts as present while its directory is missing, so an update of it staged over
HEAD needs `force`, and so does content in its directory. Its directory stays in
either case; Git deletes the content under `force`. A gitlink at the root of a
registered nested repository matches no pathspec. Nothing is removed through a
symlink that stands for a parent directory. Removal and
index updates are atomic. Empty parent directories are pruned, but untracked
contents are retained. Symlinks are removed without following their targets.
The native client never removes index entries or working-tree paths beneath a
registered nested repository root.

`rm` accepts at most 10,000 pathspecs, each at most 8 KiB after normalization.
Each HEAD, index and worktree stream is capped at 50,000 rows, and directory
pruning retains at most 10,000 prefixes. Exceeding a cap fails with `E2BIG`
before removal.

### `git reset` — `reset()`

| Git | kompjutr | |
|---|---|---|
| `--mixed` (default) | default | ★ ✔ replaces the index from `ref` |
| `--hard` | `hard` | ★ ✔ rewrites index and working tree, and clears any pending merge/replay state |
| `<commit>` | `ref` (default HEAD) | ★ ✔ |
| `-- <paths>` | `paths` | ✔ unstage those paths; clears their conflict stages; an unmatched pathspec is a no-op, as in Git |
| `--soft`, `--merge`, `--keep` | — | ✘ |

The strict argv runner also moves the current symbolic branch or detached HEAD
for whole-tree mixed and hard resets, matching Git; as in Git, an explicit
`HEAD` there fails on an unborn branch, while `reset [--hard]` without a ref and
`reset HEAD -- <paths>` succeed. Path reset leaves HEAD and
the worktree unchanged. Registered nested repository roots are excluded from
hard-reset worktree changes.

### `git checkout` / `git switch` — `checkout()`, `branch()`

| Git | kompjutr | |
|---|---|---|
| `git checkout <ref>` | `checkout({ ref })` | ★ ✔ a local branch name attaches HEAD, and wins over a same-named tag; a tag, full ref name, revision such as `main~1`, or commit detaches HEAD |
| `git checkout <ref> -- <paths>` | `checkout({ ref, paths })` | ★ ✔ HEAD stays put; absent paths are not pruned; staged and unstaged changes are overwritten, as in Git; kompjutr refuses to delete untracked content that blocks a path checkout (`ECHECKOUTFAIL`, nothing changed); Git deletes it; a pathspec that matches nothing in `<ref>`'s tree throws `EPATHSPEC` and changes nothing |
| `git checkout -f` | `force` | ✔ otherwise a blocking local change throws `ECHECKOUTFAIL`; path checkout blocks only on untracked content |
| `git checkout -b <name> [<start>]` | strict argv composition | ★ ✔ atomically creates and checks out the branch and selected tree; a remote-tracking start point records the upstream as `git branch` does; on an unborn branch without `<start>` it only renames the unborn branch |
| `git switch <branch>` / `git switch -c <name>` | strict argv aliases | ✔ switches only to an existing local branch, or creates one with `-c` |
| `git restore [--source=<ref>] <paths>...` | strict argv alias | ✔ restores only worktree bytes from stage-0 index by default or the selected tree; the index stays unchanged |
| `--orphan`, `--track`, `--merge`, `--patch` | — | ✘ |

All worktree-changing forms preserve registered nested repository roots. A
gitlink gets its index row and no directory; a switch that drops it leaves an
existing directory in place. A switch without `force` refuses over a file in a
gitlink's place, which Git overwrites, and over a staged file below a gitlink it
brings, where Git keeps both in one index. No checkout or hard reset may change
a gitlink at or above the root of a registered nested repository
(`ECHECKOUTFAIL`). An index written by 0.1.15 or older has no row for
a gitlink that checkout skipped, which reads as a staged removal; `reset` brings
it back.

The argv runner resolves pathspecs from `cwd`, whose own name is never a
pattern; path checkout updates index and
worktree, while restore is worktree-only. An explicit restore source removes a
selected tracked worktree path that is absent from that source.

Checkout, restore, reset, merge, cherry-pick, revert, and rebase put a new file
in place of a tracked one that has more than one hard link, as Git does. Its
other names keep the old content.

Checkout, merge, cherry-pick, and rebase replace ignored untracked files and
directories when writing tracked paths, as Git does. Non-ignored untracked
content and tracked changes that would be overwritten still block the operation.
Path checkout overwrites tracked changes, as Git does. Its refusal over
non-ignored untracked content is a deliberate difference: Git deletes that
content.
A branch checkout keeps staged changes on paths the current and target trees
agree on, as Git's two-way merge does; a path it takes from the target replaces
a kept entry that collides with it as file versus directory, and a changed
kept entry below a file it takes refuses the switch. Git keeps staged entries
below a file it takes only when their directory is gone from disk or a sibling
path sorts between them, an artifact of its walk order. kompjutr applies the
same rule in every order on purpose (`checkout-kept-below-taken`). With an
empty index it writes the whole target, as Git's initial checkout does when no
index exists yet: after `init`, `fetch` and `updateRef`, `checkout` must
populate the worktree rather than keep every path staged as deleted. An index
emptied by `rm --cached` looks the same, so there kompjutr writes the target
where Git keeps the deletions or refuses, and refuses over a removed file still
on disk, as untracked content the target would overwrite, where Git switches
and keeps the deletion.

### `git clean` — `clean()`

| Git | kompjutr | |
|---|---|---|
| `-n`, `--dry-run` | `dryRun` | ✔ |
| `-d` | `directories` | ★ ✔ |
| `-- <paths>` | `paths` | ✔ exact path, directory prefix, or default globs |
| `-f` | — | ★ ~ implicit: without `dryRun`, `clean()` removes |
| `-x`, `-X` | — | ✘ ignored files are always preserved |

`clean` caps its retained index and worktree path collections at 30,000 entries
and its directory collections at 30,000 entries. Visible paths considered for
removal that exceed 8 KiB fail with `E2BIG` before removal, including in dry-run
mode.

A directory in the place of a tracked file stays with all it holds, as in Git,
unless `paths` names something below it. An ignored directory anywhere in it, or
an ignored file that `paths` selects, ends that: with `directories`, Git then
removes the untracked content around it, which `status` does not list. kompjutr
removes the directories around it and keeps the files beside it.

Another repository inside the worktree stays whole, as in Git, also when `paths`
names something in it. It is a directory with an entry named `.git` and no tracked
file below it. Git checks that `.git` is a valid repository; kompjutr keeps the
directory either way. An entry named `.git` is never removed. Ignored
content in such a repository, or the repository itself being ignored, does not
open a directory in the place of a tracked file.

A directory goes whole only if `paths` selects everything in it, so a glob that
matches just its name removes nothing below it. Git takes the directory for some
of these globs, such as `*/`. Git also takes a directory named by `paths` without
`-d`; kompjutr needs `directories` for it, and without that `dir`, `dir/` and
`dir/*` remove nothing from an untracked directory.

### `git diff` — `diff()`, `diffSummary()`

| Git | kompjutr | |
|---|---|---|
| `git diff` | `{}` | ✔ working tree vs HEAD |
| `git diff <ref>` | `{ ref }` | ★ ✔ working tree vs a commit |
| `git diff <a> <b>` | `{ ref, to }` | ✔ commit vs commit |
| `git diff --cached` / `--staged [<ref>]` | `{ staged: true, ref? }` | ✔ selected tree (HEAD by default) vs stage-0 index; refuses unmerged indexes |
| `-U<n>` | `context` | ✔ |
| `--abbrev=<n>` | `abbrev` (default 7) | ✔ |
| `-- <paths>` | `paths` | ~ exact path, directory prefix, or default globs; no pathspec magic |
| `--name-only [-z]` | strict argv runner | ✔ newline- or NUL-framed changed paths; NUL output has no C quoting |
| `--numstat`, `--name-status` | `diffSummary()` | ★ ~ returns structured objects, not CLI-framed text; exact renames have `R`, source path, similarity 100, and zero line delta |
| `-M100%` (exact rename detection) | `renames` | ~ equal authoritative blob OIDs and compatible modes only; defaults on |
| similarity-scored `-M<n>`, `-C` | — | ✘ move-plus-edit remains a complete add/delete pair |
| `--binary`, `--full-index` | — | ★ ✘ no patch text an `apply` could consume; binary files emit `Binary files a/… and b/… differ` |
| `--stat`, `--color`, `--word-diff` | — | ✘ |

Output is a `diff --git` patch with correct `new file` / `deleted file` /
`old mode` / `new mode` / `index` headers. Exact moves use `similarity index
100%`, `rename from`, and `rename to` headers. Explicit `renames` overrides
`diff.renames`; the default is enabled. Detection retains at most 10,000
candidates. Exceeding the cap disables all pairing for that operation and
returns the complete add/delete output. A changed, added or removed gitlink is
left out, where Git prints a `Subproject commit` line.

## Commits and history

### `git commit` — `commit()`

| Git | kompjutr | |
|---|---|---|
| `-m <msg>` | `message` | ★ ~ **required**; an empty message throws `EMSG`; stored after Git's whitespace cleanup, as are merge messages |
| `--amend` | `amend` | ✔ |
| `--author` | `author` | ✔ |
| committer override | `committer` | ✔ |
| `GIT_AUTHOR_*` / `GIT_COMMITTER_*` | `env` | ~ read from the passed record only, never from `process.env` |
| `-a` | `add({ all: true, trackedOnly: true })` first | ✔ the argv runner composes staging and the commit, or a pending merge's continuation, in one transaction |
| `--allow-empty` | `allowEmpty: true` | ★ ✔ |
| continue a merge | `commit()` during a pending merge finalizes it | ✔ `--amend` is rejected there |
| `-F <file>`, `-S`, `--fixup`, `--squash`, `--no-verify` | — | ✘ (no hooks and no signing exist) |

Identity resolution order: explicit option → amended commit (author only) →
`env` → `user.name`/`user.email` → the binding's `defaultIdentity`. A source
wins only when it supplies both name and email; none left throws
`MissingIdentityError`.

An ordinary commit refuses a tree identical to its first parent with
`EEMPTYCOMMIT` unless the native caller sets `allowEmpty`. The same default
refuses an empty root commit; a non-empty root commit succeeds. An amend, as in
Git, refuses a tree identical to the amended commit's first parent (the empty
tree for a root or shallow commit) unless `allowEmpty` is set; amending a merge
is exempt.
Integration continuation keeps its own semantics and may create a commit
without an ordinary tree change.

### `git log` — `log()`

| Git | kompjutr | |
|---|---|---|
| `<ref>` | `ref` (default HEAD) | ★ ✔ |
| `-n <count>`, `--max-count` | `depth` | ★ ✔ |
| `--first-parent` | `firstParent: true` | ✔ follows only the first-parent chain |
| `-- <paths>` | `paths` | ✔ literal exact-or-directory-prefix selection; tree metadata only, no blob hydration |
| `--format`, `--pretty`, `--oneline` | — | ★ ~ returns `CommitView[]`, never formatted text; the caller formats |
| `<a>..<b>` (commit range) | — | ★ ✘ `log()` walks back from one tip; a range has to be bounded by the caller |
| `--follow`, `--all`, `--graph` | — | ✘ |

### `git show` — `show()`

Returns `{ commit: CommitView, patch?: string }`. `patch: true` compares a root
with the empty tree, a one-parent commit with its parent, and a merge with the
explicit one-indexed `mainline`; a merge patch without `mainline` fails loudly.
Patch reads use bounded tree traversal, exact rename detection, batched blob
reads, and promisor hydration. Tree/blob display remains ✘.

### `git rev-parse` — `revParse()`

| Syntax | |
|---|---|
| `HEAD`, branch, lightweight tag, `refs/...` | ★ ✔ resolves the ref's direct object id |
| annotated tag of a commit | ✔ the bare name remains the tag-object id, matching Git; `^0` peels it to the commit |
| full 40-char oid | ★ ✔ |
| abbreviated oid | ✔ resolved by unique prefix |
| `<rev>~<n>`, `<rev>^<n>`, `<rev>^0` | ★ ✔ chained suffixes allowed |
| `HEAD@{0}` … `HEAD@{1023}` | ✔ active new-OID reflog endpoints; composes with `^` and `~` |
| `--verify`, `--quiet` (existence probe) | `tryRevParse()` | ★ ~ returns `undefined` only for semantic absence; malformed or corrupt stored state still throws |
| `FETCH_HEAD` | ★ ✘ `fetch()` returns the tip as `fetchHead`; no `FETCH_HEAD` ref is written |
| `<rev>^{}`, `^{commit}`, `^{tree}`, `^{blob}`, `^{tag}` | ★ ✔ bounded typed peeling with authoritative type checks |
| `<rev>:<path>` | ★ ✔ returns the blob or tree oid; internal resolution also preserves the entry mode |
| `@`, `@{upstream}`, arbitrary `<ref>@{n}`, dates, `:/text`, `<a>..<b>` | ★ ✘ |

### Plumbing

| Git | kompjutr | |
|---|---|---|
| `git ls-files` / `--cached` | `lsFiles()` / `{ cached: true }` | ★ ~ returns each index path once, even when conflict stages repeat it; `{ ref }` lists one authenticated tree instead |
| `--others` | `lsFiles({ others: true })` | ★ ✔ returns files and symlinks absent from every index stage; explicit `others` defaults `cached` to false |
| `--cached --others` | `lsFiles({ cached: true, others: true })` | ★ ✔ merges unique cached and untracked paths in Git byte order |
| `--exclude-standard` | `excludeStandard: true` with `others: true` | ★ ~ reads the repository `.gitignore` hierarchy only; no `.git/info/exclude` or global excludes exist |
| `-- <pathspecs>` | `lsFiles({ paths })` | ★ ~ bounded literals and default `*`, `?`, bracket-class, and `**` globs; wildcards cross `/`. Leading `/` and all leading-`:` magic are rejected; bare leading `!` and `^` are literals |
| `--stage`, `--error-unmatch` | — | ✘ |
| `git ls-tree <ref> [<path>]` | `lsTree()` | ★ ~ one level by default; `recursive: true` returns bounded recursive mode/type/oid/path rows; a `<path>` naming a blob returns that single entry |
| `git cat-file <oid>` | `catFile()` | ★ ~ returns `{ oid, bytes }`; `filepath` or the `<oid>:<path>` shorthand reads inside a tree. ✘ `-t`, `-s`, `-p`, ✘ `-e` (a missing path throws instead of exiting non-zero) |
| `git hash-object [-w]` | `hashObject()` | ~ blobs only; `write` stores it. ✘ `-t commit\|tree\|tag`, ✘ stdin batching |
| `git update-ref <ref> <value> [<oldvalue>]` | `updateRef()` | ★ ~ direct refs support `expected` compare-and-set and guarded deletion; `null` means expected absence. Legacy `force` and `symbolic` writes remain. ✘ `--stdin` and multi-ref transactions |
| `git symbolic-ref [-q] HEAD` | `currentBranch({ fullname: true })` | ★ ~ returns the full `refs/heads/…`, and `undefined` when HEAD is detached |
| `git symbolic-ref -q <ref>`, `for-each-ref --format=%(symref) <ref>` | `readRef({ ref })` | ★ ~ exact raw `HEAD` or full `refs/...`; returns `symbolic`, `direct`, or `absent` without following the target or checking object existence |
| `git rev-list --left-right --count <current>...<upstream>` | `divergence({ current, upstream })` | ★ ~ returns exact `ahead`/`behind` plus `identical`, `ahead`, `behind`, `diverged`, `unrelated`, or `shallow` |
| `git merge-base --all <current> <incoming>` | `mergeBase()` | ★ ~ returns every bounded best base plus `already-merged`, `fast-forward`, `divergent`, `unrelated`, or `shallow` classification |
| `git read-tree`, `git write-tree`, `git commit-tree` | `readTree()`, `writeTree()`, `commitTree()` | ★ ✔ ordinary calls target the checkout index; `commitTree()` writes one detached authenticated commit and moves no ref; maintenance keeps the old unreachable tree and parents it names, with all their content and history, while the commit is inside its grace period |
| `GIT_INDEX_FILE=<throwaway>` around those commands | `withScratchIndex({ name }, callback)` | ★ ~ the synchronous callback receives `readTree`, `add`, `writeTree`, `commitTree`, and `replaySnapshot`; all scratch rows are transaction-scoped and no index file or persistent alternate index exists |
| `git diff --binary --full-index <snap>^ <snap>` then `git apply --3way --cached` | `scratch.replaySnapshot({ snapshot, onto })` | ★ ~ index-only replay while all objects share one store; clean results return a tree, conflicts return physical stage rows and change no index or ref; generated conflict bytes may remain as unreferenced loose objects for maintenance. ✘ textual patch interchange |
| general `git rev-list`, ref enumeration through `git for-each-ref` | — | ✘ the bounded reads above do not expose general enumeration |

Loose-object reads join object metadata and ordered chunk payload in one cursor.
They retain the final decoded object, one current feed, and fixed inflater
state—not an aggregate metadata preflight or every compressed chunk. Chunk
sequence, encoded size, inflater progress, and final size are checked while
decoding.

`others` leaves out entries named `.git`. It lists the files of a directory that
holds one, where Git names only the directory.
Omitted selection remains cached-only. `excludeStandard` requires `others`.
Any presence of `cached`, `others`, or `excludeStandard`, including `false`, is
rejected with `{ ref }`. Native client calls prune registered nested checkout
roots instead of returning Git's ordinary directory row for them. Combined
worktree selection accepts at most 64 pathspecs and scans at most 100,000 merged
source rows. The `ls-files.cached` and `ls-files.combined` benchmark rows report
statement and returned-row cost against the at-most-1,000 target. Result and
matcher state remain byte-bounded, and structural or memory excess fails instead
of truncating. A target miss is optimization evidence and does not reject the
selection.

## Branches, tags and refs

### `git branch` — `branch()`, `branchDelete()`, `branchRename()`, `branchList()`

| Git | kompjutr | |
|---|---|---|
| `git branch <name> [<start>]` | `name`, `startPoint` | ★ ✔ start point peels annotated tags; a remote-tracking start point records `branch.<name>.remote`/`merge` in the same transaction, as Git's default `branch.autoSetupMerge=true` does |
| `-f`, `--force` | `force` | ✔ typed API only; the strict argv runner rejects force-create/reset |
| `-d` | `branchDelete({ name })` | ★ ✔ deletes only when the tip is provably reachable from the comparison commit; removes the `branch.<name>.*` config section in the same transaction; retains bounded recovery history |
| `-D` | `branchDelete({ name, force: true })` | ✔ bypasses only the reachability proof |
| `-m <new>` / `-m <old> <new>` | `branchRename({ newName })` / `branchRename({ oldName, newName })` | ★ ✔ atomically moves the direct ref, selected symbolic `HEAD`, and bounded `branch.<name>.*` config |
| `--list` | `branchList()` | ✔ names only |
| `--show-current` | `currentBranch()` | ★ ✔ `undefined` on a detached HEAD |
| `--set-upstream-to`, `--contains`, `-v` | — | ★ ✘ set upstream through `configSet("branch.<n>.remote"/"…merge")` |

Safe deletion prefers the branch's configured local or remote-tracking
upstream when that direct target exists. Otherwise it compares with the active
checkout's HEAD commit, including a detached HEAD. Invalid, corrupt, or
over-bound upstream configuration fails closed; shallow or over-budget graph
proofs fail with `ESHALLOW` or `E2BIG` rather than deleting.

Every checkout in the shared repository is checked before deletion. A branch
attached to any checkout fails with `EBRANCHFAIL`, even with `force`. Force also
does not bypass authoritative commit validation, structural bounds, or the
transactional expected-tip guard that prevents deleting a concurrently moved

Rename has no force mode. It rejects an occupied destination, a detached
selected checkout, a source attached to another checkout, destination branch
config, and an active operation. As in Git, renaming the selected checkout's
unborn branch moves only `HEAD` and its `branch.<name>.*` config, and a rename
onto the same name succeeds without moving a ref or config; unlike Git, neither
writes a reflog entry. Explicit upstream management (`--track`,
`--set-upstream-to`) and remote rename remain separate, unsupported operations.

The strict argv runner exposes normal create, safe and force delete, rename,
list, and show-current through the exact spellings in [Strict local argv
runner](#strict-argv-runner).

### `git tag` — `tag()`, `tagDelete()`, `tagList()`

| Git | kompjutr | |
|---|---|---|
| `git tag <name> [<object>]` | `name`, `object` (default HEAD) | ~ **lightweight tags only** |
| `-f` | `force` | ✔ |
| `-d` | `tagDelete()` | ✔ |
| `--list` | `tagList()` | ✔ |
| `-a`, `-m`, `-s`, `-u` | — | ✘ kompjutr never *creates* an annotated tag. Annotated tags fetched from a remote are stored, read and peeled correctly |

### Reflog and ref recovery — `reflog()`, `recoverRef()`

| Git | kompjutr | |
|---|---|---|
| `git reflog [<ref>]` | `reflog({ ref, limit, before })` | ~ returns typed rows newest-first; default 100, maximum 1,000, ordinal cursor |
| `git reflog expire` | — | ~ fixed policy: both at most 90 days old and among newest 1,024 rows per ref |
| recover a prior direct ref | `recoverRef({ ref, source, expectedCurrent })` | ✔ selects an active old/new endpoint, verifies the object, and uses CAS |
| branch log after deletion | retained active entry | ~ unlike Git's per-branch log deletion, retained for bounded recovery and future GC roots |
| formatted output, date selectors, arbitrary `<ref>@{n}` | — | ✘ typed reads and `HEAD@{n}` only |

Every successful direct-ref or raw `HEAD` movement records bounded raw and
resolved endpoints, optional actor, timestamp/timezone, and an internal reason in
the same transaction as the mutation. Failed, stale, no-op, unpublished, and
rolled-back movements record nothing.

## Remotes and network

Transport is Smart HTTP over `http(s)` only. Authentication is `headers` or an
`onAuth` callback; there are no credential helpers and no `.netrc`. `headers` go
with every request. `onAuth` is asked after a 401, and after a 429 to a GET that
carried no `Authorization` header, since a host may rate-limit such requests by
address.

Native `clone()`, `fetch()`, `pull()`, `push()`, and `lsRemote()` accept an
`AbortSignal` as `signal`. A confirmed cancellation throws `EABORTED`
with `signal.reason` as its cause. Clone and fetch check immediately before
their synchronous local publication; once publication starts, it completes and
the operation succeeds even if the signal is aborted afterwards. Interrupted
pack ingest remains invisible, and a retry renegotiates from published state.

Every received pack is checked at ingest
([ADR-0029](../decisions/0029-check-fetched-connectivity-per-pack.md)). Ingest
records each object's type and the references its objects make: a commit's tree
and parents, a tag's target with its declared type, and tree entries by mode (a
`160000` gitlink is not checked). Inside the pack's publication transaction, a
reference to an object in the pack, or in a pack this fetch already accepted,
must have the expected type; a mismatch is `ECORRUPT`. An unresolved OID that
references expect as two different types, or a pack holding one OID as two
types, is `ECORRUPT` in every mode. A commit in the shallow
boundary (stored boundary plus the response's `shallow`, minus `unshallow`) has
unchecked parents. In a filtered fetch, the referenced blobs that no pack of
the fetch delivered, minus blobs already present, become promises in that same
transaction. A failed check leaves the pack unpublished.

When the store held no loose object, complete pack, or promise as the fetch
began, every reference must resolve inside the fetch's packs. A missing object
fails the fetch with `EFETCHFAIL`, including a missing subtree and a dangling
object no fetched ref reaches; Git accepts such a dangling object.

Any other store follows Git's `--not --all` rule against the refs and the
`HEAD` of every checkout as they stood when the fetch began. A reference that
no pack of the fetch resolves must be:

- a commit or tag reachable from those refs. One commit walk over the parsed
  commit rows, stopping at shallow boundaries, serves the whole fetch: it exits
  once every queried commit is found, resumes from its frontier for a later
  query, and has no commit bound. Tag refs are peeled only when the commit walk
  alone does not answer;
- a blob that is present or promised, or, in a filtered fetch, becomes a
  promise;
- a tree inside the root-tree closure of a commit proven that way, or a present
  tree whose closure is present: every subtree present and every blob present
  or promised. Both closures are read through the tree walk. A subtree with no
  projection row is an absent object (`EFETCHFAIL`); one with an incomplete
  projection fails with `ECORRUPT`. After the first proven commit, each further
  root tree is walked as a diff against the previous one, and a closure check
  does not descend into a subtree an earlier one verified.

A present object of another type is `ECORRUPT`; anything else fails with
`EFETCHFAIL`, and the pack stays unpublished. A commit that is present but not
reachable, such as one left by an earlier failed fetch or one whose tree
maintenance already swept, is not trusted.

Want selection skips a root only when it is reachable from those refs, and
annotated-tag auto-follow and its fallback round count a peeled target only
when a pack of this fetch delivered it or the refs reach it. A root that is
merely present is fetched again. Before refs publish, each root and each
tag-peel hop must be in one of the fetch's packs or reachable from the starting
refs; root types and tag peels are checked, with no history walk over trees.

Promised-blob lookups keep the bounded requested-ID batch as the outer side of
the join and seek each promise by `(repo_id, oid)`. They do not enumerate the
repository's unrelated promises for every reference or hydration batch.
Initial checkout hydration uses multiple negotiations when necessary, each with
at most 16,384 distinct blob IDs. The tree cursor closes before network I/O;
subsequent passes skip blobs already published by earlier batches.

Push has a stricter certainty boundary. Cancellation before receive-pack POST
invocation is `EABORTED`. After invocation, an abort, transport failure,
non-401 HTTP response, malformed response, or incomplete or invalid
`report-status` is `EPUSHUNCERTAIN`: the remote may have applied the update, so
callers must inspect remote state rather than automatically retry. Known-local
request-body failures remain `E2BIG` or `EPUSHLOCAL`; authentication failure
remains `EAUTH`; and a 401 rejects the attempt before the remote consumes it,
so it is safe to authenticate and retry once as soon as its status arrives, or
to return `EABORTED` if cancelled before that retry. Complete `report-status`
always returns the confirmed `PushResult`. Configured-remote tracking
reconciliation then runs synchronously and does not observe cancellation; a
local failure appears only as `tracking: { outcome: "failed", code, message }`
and never replaces the confirmed remote result with `EABORTED` or
`EPUSHUNCERTAIN`.

### `git ls-remote` — `lsRemote()`

| Git | kompjutr | |
|---|---|---|
| `<remote>` / explicit URL | `remote` (default `origin`), `url` | ★ ✔ |
| no pattern | omitted `patterns` | ✔ returns the complete bounded advertisement |
| `<patterns>...` | `patterns` | ★ ✔ Git tail-wildmatch literals, `*`, `?`, bracket classes, negation, and escapes |
| `--symref` | `headRef` in the result | ✔ validated advertised `HEAD` target |
| peeled annotated tags | `refs` entries ending in `^{}` | ✔ retained in advertisement order |
| auth | `headers`, `onAuth` | ✔ |

Each call performs one logical `upload-pack` discovery and makes no repository
mutation. It returns `{ refs, headRef }`; an empty pattern match still returns
the observed `headRef`. The shared options accept `onProgress` and `onMessage`,
but discovery has no upload or side-band events to emit through them.

### `git remote` — `remoteAdd()`, `remoteRemove()`, `remoteList()`, URL access

| Git | kompjutr | |
|---|---|---|
| `remote add <name> <url>` | `remoteAdd({ name, url })` | ★ ✔ |
| `remote remove <name>` | `remoteRemove()` | ★ ✔ |
| `remote`, `remote -v` | `remoteList()` | ★ ✔ `{ name, url }[]` |
| `remote get-url <name>` | `remoteGetUrl({ name })` | ★ ✔ fetch URL |
| `remote set-url <name> <url>` | `remoteSetUrl({ name, url })` | ★ ✔ replaces the existing fetch URL |
| `remote set-url --add/--delete`, `remote rename`, `remote prune`, `remote show` | — | ✘ |

Both typed URL operations require exactly one configured fetch URL and reject a
missing or multi-valued remote. `remoteSetUrl()` changes the next fetch target
and the push target when no separate `remote.<name>.pushurl` is configured.
Remote names are capped at 2,189 UTF-8 bytes and URLs at 8,192 UTF-8 bytes;
stored values are authenticated before either operation returns or mutates.

### `git fetch` — `fetch()`

| Git | kompjutr | |
|---|---|---|
| `<remote>` / explicit URL | `remote` (default `origin`), `url` | ★ ✔ |
| no ref selector | default | ✔ fetches every advertised `refs/heads/*`; `singleBranch: true` selects the remote HEAD branch instead |
| one legacy selector | `ref`, `remoteRef` | ✔ exact branch-compatible selection |
| one or more refspecs | `refspecs: [{ source, destination, force? }]` | ★ ✔ full `refs/...` names, exact and one-star wildcard mappings |
| `FETCH_HEAD` | `fetchHead` in the result | ★ ~ an oid, not a written ref: `reset --hard FETCH_HEAD` becomes `reset({ ref: fetchHead })` |
| `--depth <n>` | `depth` | ✔ shallow boundaries are recorded and honoured |
| `--deepen <n>` | `deepen` | ✔ positive safe integer; relative to the captured shallow boundary and mutually exclusive with `depth` and `unshallow` |
| `--unshallow` | `unshallow: true` | ✔ removes the complete authenticated boundary; a complete repository fails with `EINVAL` before network |
| `--single-branch` | `singleBranch: true` | ✔ |
| default tag following | `tags: undefined` | ✔ auto-follows advertised tags whose peeled targets were already held or become held through the selected coverage; an explicit ref selector does not auto-follow other tags |
| `--tags` | `tags: true` | ✔ fetches every advertised tag |
| `--no-tags` | `tags: false` | ✔ disables automatic tag following |
| `--prune` | `prune` | ✔ |
| `--filter=blob:none` | `filter: "blob:none"` | ✔ protocol-v0 filtered fetch with durable promises |
| cancel | `signal` | ✔ confirmed cancellation is `EABORTED`; no refs or shallow boundary publish |
| mapped `--depth`, mapped `--prune` | — | ✘ rejected rather than mixed with typed mappings |
| `--all`, mapped deepening, other filters, `--recurse-submodules` | — | ✘ |

Legacy fetch returns `{ mode: "legacy", defaultBranch, fetchHead, updates: [] }`.
Mapped fetch returns `{ mode: "mapped", defaultBranch, fetchHead: null,
updates }`, with updates ordered by destination UTF-8 bytes. Exact missing
sources fail; an unmatched wildcard is a successful discovery-only no-op.
Both forms run one engine. Legacy selection lowers to mappings: each selected
branch of a remote the URL belongs to becomes a forced
`refs/heads/<b>:refs/remotes/<remote>/<b>` mapping, each selected tag a
non-forced tag mapping, and any other selected ref is fetched for `fetchHead`
alone. Depth, deepening, prune, remote HEAD, and tag following are options only
legacy selection sets. Every fetch sends the captured shallow boundary and
recent local commits as `have`s, and skips the transfer when every wanted object
is held unless a depth request must renegotiate the boundary. A remote
`refs/heads/*` source that does not point to a commit fails with `ECORRUPT`,
whatever its destination. Fetch never requests `thin-pack`, so an incremental
fetch may transfer more than Git's; a depth-limited fetch receives the whole
snapshot of its new boundary. A server that sends a thin pack anyway, or a
delta chain deeper than 4,095 edges (Git's `pack-objects` limit), fails with `ECORRUPT` and moves no ref. One
complete validated pack precedes atomic publication of selected destinations.
Interrupted ingest, a stale candidate, or one invalid destination moves no ref.
Every selected ref is authenticated against the received objects before
publication; a transfer that omits one fails with `EFETCHFAIL` and moves no ref.
Each received pack is checked before it publishes, as described above, so a
pack whose graph is not connected never becomes readable. Immediately before
ref publication, under the publication guard, every selected root and tag
target must be in a pack of this fetch or reachable from the refs the fetch
began with; a fetch that reuses existing objects without a transfer therefore
only names objects already reachable. Rejection leaves refs and shallow state
unchanged; a pack accepted earlier in a fetch that then fails may remain for
maintenance.
Sideband responses require a terminating flush and reject empty packets or
unknown channel numbers.
A selected tag is still fetched when it is itself the explicit selector. Tag
publication authenticates annotated chains and never clobbers a different
existing local tag. Auto-follow silently preserves an existing local tag, while
`tags: true` and an explicitly selected tag reject a different local target
with `ETAGFAIL` and publish no refs.

Remote-tracking refs move only for a remote the fetched URL belongs to: its
configured URL, or a named remote that has none yet. An explicit `url` that
contradicts the configured URL publishes `FETCH_HEAD`, tags, and mapped
destinations alone — no `refs/remotes/<remote>/` update, HEAD, or prune.

Filtered fetch requires a configured remote whose current URL matches the
requested URL. An unconfigured explicit URL, or a configured remote repointed
after its first filtered fetch, fails with `EPROMISORREMOTE` before discovery.

### `git pull` — `pull()`

| Git | kompjutr | |
|---|---|---|
| `<remote> <branch>` | `remote`, `url`, `ref`, `remoteRef` | ✔ falls back to `branch.<n>.remote` / `branch.<n>.merge` |
| fetch all configured heads / one upstream | `singleBranch` | ~ defaults to canonical all-head coverage for a configured pull; `true` limits head coverage to the upstream |
| `--ff` (default) / `--no-ff` | `fastForward` | ✔ also reads `pull.ff` |
| `--ff-only` | `fastForwardOnly` | ✔ |
| `--no-commit` | `commit: false` | ~ native only |
| `-m <msg>` | `message` | ~ native only |
| `--rebase` / `pull.rebase=true` | `rebase: true` | ✔ non-interactive linear replay; a merge of local side commits throws `EUNSUPPORTED`, even when the upstream is already contained; `merges`/`m` and `interactive`/`i` are unsupported |
| local-path remote | — | ✘ throws `UnsupportedOperationError` |
| `--autostash`, `--recurse-submodules` | — | ✘ |

Pull resolves the upstream before it fetches: a branch with neither an explicit
`remoteRef` nor `branch.<n>.merge` fails without network traffic, where Git
fetches the remote first and then refuses.

Pull targets the checked-out symbolic branch only. Its default fetch coverage
accepts only the canonical
`+refs/heads/*:refs/remotes/<remote>/*` mapping, updates every advertised head
and auto-followed tag in that coverage, but integrates exactly the configured or
explicit upstream commit. A different configured `remote.<name>.fetch` refspec
fails with `EUNSUPPORTED`; it is not partially interpreted. Setting
`singleBranch` to `true` limits head coverage to the upstream. A configured
upstream still auto-follows tags whose peeled targets were already held or
become held through that coverage, while an explicit `remoteRef` defaults to
exact, tagless coverage unless `singleBranch: false` requests canonical
coverage.

`pull()` returns `PullResult`, discriminated by `strategy`, with either the
existing `MergeResult` or the restart-safe `RebaseResult`. An explicit `rebase`
boolean overrides `pull.rebase`; merge remains the default. Rebase pull rejects
merge-only author, message, commit, and fast-forward options and ignores
`pull.ff`.

Fetch publication completes before local merge or replay begins. Pull captures
the fetched upstream OID, then revalidates HEAD, upstream configuration, and
strategy before integration. A replay conflict or later local failure leaves
remote-tracking publication intact. A pending rebase journal keeps that captured
OID even if the tracking ref or pull configuration later moves.

Because no SQLite transaction spans an HTTP await, a successful fetch stays
visible even if the integration afterwards refuses (`ESTALEHEAD`,
`ESTALEUPSTREAM`, dirty worktree, fast-forward-only, or a conflict).

### `git push` — `push()`

| Git | kompjutr | |
|---|---|---|
| one legacy branch | `remote`, `ref`, `remoteRef` | ~ translated through the structured operation; a named `ref` updates the remote branch of the same name, as Git does. An omitted `ref` pushes in upstream mode: the current branch goes to its upstream on that remote, or to the same name when it has none. Git's default `push.default=simple` instead exits 128 when the upstream's name differs from the branch's or no upstream is set |
| `<src>:<dst>` mappings | `refspecs: [{ source, destination, force? }]` | ★ ✔ exact refs, one-star wildcards, full-OID sources, and custom namespaces |
| explicit URL | `url` | ✔ also honours `remote.<n>.pushurl` |
| `--force` | legacy `force`, or per-mapping `force` | ★ ✔ |
| `--delete` | legacy `delete`, or `{ source: null, destination }` | ★ ~ several explicit deletions may share one request; a legacy deletion of a short branch name the remote lacks throws `EDELETEMISSING` before POST, as Git refuses it; a full `refs/` name the remote lacks is a no-op, where Git sends it and the remote warns. A mapped deletion of an absent ref is a no-op, where Git refuses a short `:<dst>` |
| `--force-with-lease=<ref>:<expect>` | `leases: { [destination]: { expected: oidOrNull } }` | ✔ partial per-destination map; `null` expects absence |
| tracking-derived lease | `leases: { [branch]: { tracking: true } }` | ✔ named remotes and branch destinations only; snapshots the tracking OID before discovery |
| `--atomic` | `atomic` | ★ ✔ requires the advertised capability |
| `--push-option=<text>` | `pushOptions` | ✔ bounded protocol-v0 push options |
| cancel | `signal` | ✔ outcome follows the pre-POST, uncertain POST, and confirmed-status states above |
| `--tags`, `--all`, `--mirror`, `--set-upstream` | — | ✘ |

Returns ordered `PushResult` with overall `ok`/`error`, unpack status, one row
for every expanded destination, and a separate tracking outcome. A complete
`report-status` resolves even when the server rejects some or all refs; malformed
or incomplete status after POST is uncertain and throws. No-op destinations are
reported without commands, and a wholly unmatched wildcard returns an exact
empty result without discovery. A configured remote reconciles only successful
branch destinations after status; custom refs and explicit URLs never create
tracking refs. Like Git, tracking refs take the targets `report-status`
confirmed; push does not rediscover, so a server hook that rewrites a ref is
seen on the next fetch. Reconciliation reports `updated`, `unchanged`, `stale`,
or `failed` without hiding a confirmed remote result. Pushing from a
detached HEAD without an explicit legacy `ref` throws `EDETACHED`.

Lease keys normalize to expanded destination refs. Every listed destination,
including a no-op, is compared with discovery before hydration, pack planning,
or POST. Any mismatch throws `ESTALELEASE`, sends no receive-pack POST, and
leaves every destination unchanged. A matching lease does not imply force;
ordinary non-fast-forward checks still require explicit `force`. The discovered
OID remains the receive-pack command's expected old value, so a remote update
after lease comparison is still rejected by the server-side request CAS.

## Integration

All four commands below use the same bounded three-way engine and durable
operation journal, so each survives a Durable Object restart mid-way. The
operation plan and its anchors are immutable after creation. Continue, skip, and
abort trust the stored journal. Each checks the original HEAD and the journal
kind; rebase continue and skip also check the phase, and continuing a conflicted
operation refuses unmerged index entries. None of them re-plans the integration.
Caller input is checked before it is written. A merge, cherry-pick, revert, or
rebase `author` or `committer` option, and the resolved committer (plus the
merge or revert author) of every commit these commands write, fails with
`EINVAL` when it is empty, contains NUL, LF, CR, `<` or `>`, or is not canonical
UTF-16, and with `E2BIG` above 1,024 UTF-8 bytes. An invalid option fails before
the operation starts. A merge `message`, and any message a journal stores, fails
with `EINVAL` on NUL or non-canonical UTF-16 and with `E2BIG` above 1 MiB.
Ordinary reads use plain projections. A replay or one-shot operation transition may
change only `phase`, `empty_reason`, the `current_step` cursor,
`current_parent_oid`, `replayed_count` and `skipped_count`, `committer_name`
and `committer_email`, the current step's `outcome` and `result_oid`, and the
bounded conflict snapshot. Its outer synchronous SQLite transaction owns the
authoritative reread, index/worktree changes, conditional journal transition,
and maintenance-root epoch bump.
Supported public mutation re-entry fails with `EREENTRANT`.

Two restrictions are deliberate:

- **A pending integration owns the checkout.** Until it continues, skips, or
  aborts, every command that moves a ref, the checkout, or a remote fails with
  `EOPACTIVE` (`EMERGEACTIVE` while a merge is pending): branch create, rename
  and delete, tag create and delete, checkout, switch, restore, clean, mixed
  and path reset, fetch, pull, push, starting a second merge, cherry-pick,
  revert or rebase, `updateRef()`, and `recoverRef()`.
  Staging (`add`, `rm`) stays available for resolution, a hard reset clears
  the operation, and `commit()` finalizes only a pending merge. Git runs most
  of these beside its sequencer state, refusing only some (a checkout or a
  second merge over unmerged entries); the journal's plan and anchors are
  immutable, so kompjutr refuses all of them rather than replan.
- **Merge, cherry-pick, revert and rebase need a checked-out branch.** On a
  detached HEAD each fails with `EDETACHED` before it starts; Git integrates
  into the detached HEAD.

Merge abort and cherry-pick or revert skip and abort run Git's
`reset --merge` to HEAD over every path, not only the paths the operation
touched. An index entry that matches HEAD keeps its worktree file, edited or
deleted. Every other entry, whether the operation or the user staged it,
returns to HEAD in the index and the worktree, even when its file was already
missing before the operation started; a staged new file is removed, and a path
the index lacks but HEAD has is written back. They fail with
`ECHECKOUTFAIL` and change nothing when such an entry's file is present and
differs from the entry (`Entry '<path>' not uptodate`), or when an untracked
file, including one `rm --cached` untracked, stands where HEAD's tree writes
one (`Untracked working tree file '<path>' would be overwritten`). Conflicted
paths are reset regardless. Rebase skip and abort are Git's `reset --hard`:
they discard staged and unstaged edits alike and refuse only over such an
untracked file.

When the two sides put a regular or executable file and a symlink at the same
path, the symlink stays at the logical path and the regular side is materialised
at a collision-checked `~<label>` relocation, matching Git. Index stages are
split by mode class; when a merge base exists, its stage follows the primary or
relocated path with the same mode class. Both physical paths are journaled, so
continue and abort find them after a reopen. A distinct-type conflict involving a gitlink
cannot be materialised and fails atomically with `EUNSUPPORTED`.

### `git merge` — `merge()`, `mergeContinue()`, `mergeAbort()`

| Git | kompjutr | |
|---|---|---|
| `git merge <commit>` | `theirs` | ★ ✔ exactly two heads |
| — | `ours` | ~ optional assertion; it must name the checked-out branch, else `EWRONGHEAD` |
| `--ff` (default) / `--no-ff` | `fastForward` | ✔ |
| `--ff-only` | `fastForwardOnly` | ★ ✔ |
| `-m <msg>` | `message` | ✔ |
| `--no-commit` | `commit: false` | ✔ leaves a resumable pending merge |
| `--continue` | `mergeContinue()` or plain `commit()` | ✔ |
| `--abort` | `mergeAbort()` | ✔ `reset --merge` to HEAD; refuses over an unstaged edit to a reset path as Git does |
| `--squash` | — | ✘ |
| `-s <strategy>`, `-X ours\|theirs\|patience`, `--conflict-style` | — | ✘ one built-in three-way strategy, default markers |
| rename detection | — | ✘ a path renamed on one side and edited on the other conflicts as modify/delete; Git follows the rename and merges cleanly |
| octopus (3+ heads) | — | ✘ |
| `--allow-unrelated-histories` | — | ✘ unrelated histories are refused |

Conflicts write index stages 1–3 plus marker bytes. A file/directory conflict
also relocates the file side to a collision-checked `~<label>` path. A merge that
has to add or change a gitlink, a fast-forward one included, is refused with
`EUNSUPPORTED` before anything changes; `checkout` of the same commit works. One
that drops a gitlink is refused (`ECHECKOUTFAIL`) while its directory holds
content, where Git leaves the directory.
The strict argv runner admits only `merge --continue` and `merge --abort`; merge
start remains available only through the typed API and pull orchestration.

### `git cherry-pick` — `cherryPick()` + `…Continue/Skip/Abort()`

| Git | kompjutr | |
|---|---|---|
| `git cherry-pick <commit>` | `source` | ~ **one commit per call**; no ranges, no lists |
| `-m <parent>` | `mainline` | ✔ required for a merge commit |
| message / committer override | `message`, `committer` | ~ kompjutr extension; author and message are inherited by default. As in Git, an uninterrupted pick keeps the inherited message verbatim from its first non-blank line; a continued pick cleans it as Git's editor does (whitespace, and lines starting with `#` dropped); a given message gets the whitespace cleanup of `-m` |
| `--continue` / `--skip` / `--abort` | `cherryPickContinue()` / `…Skip()` / `…Abort()` | ✔ |
| `-n`, `-x`, `-e`, `-s` | — | ✘ |

### `git revert` — `revert()` + `…Continue/Skip/Abort()`

Same shape: one `source` per call, `mainline` for merge commits, `message` /
`author` / `committer` overrides, and continue/skip/abort. ✘ ranges, ✘ `-n`.
The default message follows Git 2.43 and later: reverting a commit titled
`Revert "X"` writes `Reapply "X"`; deeper chains stay nested.

`ReplayResult` is `committed`, `conflicted`, or `empty` with reason `source`
(the source changed nothing) or `result` (the result equals the current tree).
An empty start suspends a cherry-pick for explicit cancellation, as Git does;
an empty revert start completes immediately and leaves no operation. A
`…Continue()` whose index equals the current tree returns `empty` and keeps
either operation pending, as Git does; once changes are staged, continue
commits them with the operation's message and identities.

### `git rebase` — `rebase()` + `…Continue/Skip/Abort()`

| Git | kompjutr | |
|---|---|---|
| `git rebase <upstream>` | `upstream` | ★ ✔ |
| `--continue` / `--skip` / `--abort` | `rebaseContinue()` / `rebaseSkip()` / `rebaseAbort()` | ★ ✔ |
| committer override | `committer`, `env` | ✔ |
| conflicts | `add()` / `rm()`, then `rebaseContinue()` | ★ ✔ index stages 1–3; survives reopen |
| `--onto <newbase> [upstream] [branch]`, `--root [branch]` | — | ✘ |
| `-i`, edit/reword/squash/fixup/drop, `--autosquash`, `--exec` | — | ✘ |
| `--rebase-merges` | — | ✘ merges are dropped when the upstream holds their other parents; otherwise `EUNSUPPORTED` |
| `--update-refs` | — | ✘ only the checked-out branch is published |
| `--keep-empty`, `--no-ff` | — | ✘ fixed empty-commit and fast-forward policy |
| `-X <strategy-option>` | — | ✘ one built-in three-way strategy |
| `--autostash` | — | ✘ the start requires a clean index and worktree; a changed gitlink counts, which Git ignores |

Restrictions, each a stable error rather than a fallback:

- a merge commit in the replayed range is dropped, as Git does without
  `--rebase-merges`, when the upstream already reaches its other parents; a
  merge that brings in commits the upstream lacks throws `EUNSUPPORTED`,
  where Git replays them in its topological order, and so does a root commit
  in the range;
- exactly one merge base is required (`EUNSUPPORTED` otherwise);
- a shallow boundary throws `ESHALLOW`, unrelated histories throw `EUNRELATED`;
- at most 4,096 replayed commits (`E2BIG`);
- HEAD must be an existing checked-out symbolic local branch, with a clean index
  and worktree;
- one materialized tree object holds at most 10,000 entries, a replay step
  joins at most 200,000 paths across its three trees, and checkout keeps at
  most 16 MiB of pending removal paths (`E2BIG`); the repository size is
  otherwise not capped, because the baseline preflight, the clean-worktree
  check, and the overwrite guard stream and hash in fixed batches; a refusal
  names the first 100 blocking paths of each kind and counts the rest; gitlinks
  cannot be materialized;
- source messages must be valid UTF-8 without an `encoding` header.

`RebaseResult` is `up-to-date`, `completed` (with `replayed`, `skipped`,
`fastForward`), or `conflicted`. During replay the branch stays at its original
OID while the immutable journal plan owns the unpublished results. Each
transition updates only the mutable journal fields listed above; it does not
replace or re-authenticate the complete plan. Completion publishes the branch
once; continue, skip, and abort work after a cold reopen. Source-empty commits
are retained, while commits whose patch becomes empty on the new parent are
skipped. No patch-id is computed: a commit already upstream is skipped only when its
replay becomes empty, so where the upstream later changed the same lines Git
skips it and kompjutr stops on a conflict. A rebase onto an upstream HEAD
already contains is `up-to-date` only when HEAD's first-parent chain down to
it holds no merge, as in Git; otherwise the range is replayed, and a range of
only dropped merges completes at the upstream with nothing replayed.
The strict argv runner exposes start, continue, skip, and abort. Its worktree
materialization excludes registered nested repository roots, including after a
cold reopen.

## Maintenance

### Bounded storage maintenance — `maintenance()`

`maintenance({ dir? })` advances one durable repository-scoped action. Repeated
calls snapshot roots from every linked checkout, mark logical and physical
reachability, then classify and sweep loose objects and packs, deleting storage
whose fixed 14-day grace period had elapsed when the run started. An older
unreachable object stays while an unreachable object still inside its own grace
period names it, directly or through others, as in `git gc`. So a commit from
`commitTree()` keeps its tree and its parents' history until a ref names it or its
14 days pass. Packs are kept or deleted whole: an unreachable object that shares a
pack with a reachable one stays, but does not keep what it names elsewhere.
Reachable loose objects stay loose; nothing is repacked. The operation has no public page-size, grace, or
pack-tuning options.

The result is discriminated by `status: "progress" | "complete"`. It reports the
durable phase after the call (`roots`, `mark`, `loose`, `packs`, or `finish`),
stable run ID, restart marker, reachable and queued objects, reclaimed objects
and packs, and reclaimed bytes.
`nextEligibleAt` is `null` during progress and reports the next grace boundary
only on a complete `finish` result. While the root epoch is stable, calling
again before a future boundary returns the same terminal result. Root drift or
the eligibility boundary starts a fresh run without also consuming its first
root page.

Every call samples the runtime clock once and stays below the operation SQL and
memory ceilings. Root discovery decodes refs, checkout HEADs, retained reflogs,
index entries, index baselines, shallow boundaries, and checkout selection from
one bounded keyset projection per page. Operation journals expose their own
bounded root page instead of being reread in full. Root-epoch drift restarts
discovery before destructive work. Cold reopen and calls through any linked
checkout resume the same shared run.

## Configuration

### `git config` — `configGet()`, `configSet()`

| Git | kompjutr | |
|---|---|---|
| `git config <key>` | `configGet({ path })` | ★ ✔ dotted key |
| `--get-all` | `all: true` | ✔ |
| `git config <key> <value>` | `configSet({ path, value })` | ★ ✔ string, boolean or number |
| `--unset` | `value: undefined` | ✔ |
| `--add` | `append: true` | ✔ |
| `--global`, `--system`, `--file` | — | ★ ✘ one repository-scoped store; no file, no include directives, no scope precedence |
| `git -c <key>=<value> <cmd>` (per command) | — | ★ ✘ pass the value as an operation option instead |
| `--list`, `--edit` | — | ✘ |

Keys the engine actually reads:

| Key | Effect |
|---|---|
| `user.name`, `user.email` | commit identity |
| `remote.<name>.url` | fetch/clone/push URL |
| `remote.<name>.pushurl` | push URL override |
| `remote.<name>.fetch` | written by clone; pull's all-head coverage requires the canonical mapping, status and safe branch deletion recognise its tracking namespace, and standalone `fetch()` does not parse it |
| `branch.<name>.remote`, `branch.<name>.merge` | upstream for pull, push, status metadata, and safe branch deletion |
| `pull.ff` | pull fast-forward policy |
| `pull.rebase` | `1`, `true`, `yes`, or `on` select rebase; empty, `0`, `false`, `no`, or `off` select merge; `m`, `merges`, `i`, and `interactive` are unsupported |
| `core.quotePath` | read by `statusFormatOptions()`; defaults to true |
| `status.renames`, `diff.renames` | default exact-rename detection for the respective operation |
| `core.bare` | recorded by `init({ bare: true })`, otherwise inert |

Every other key is stored and returned verbatim but has **no effect** —
including `core.autocrlf`, `core.fileMode`, `core.ignorecase`,
`merge.conflictStyle`, other keys under `status.*` or `diff.*`, and anything
under `gc.*`. The reference workload also sets `safe.directory`,
`init.defaultBranch` and `credential.helper`; those three are inert here.

## Not implemented

These have no typed method, no admitted local argv form, and no equivalent.
`stash` methods throw `UnsupportedOperationError`; the rest simply do not exist
on the surface.

- **State:** `stash` (push/list/pop throw), `rerere`, `notes`
- **Layout:** worktree `move`, `repair`, `lock`, `unlock`, worktree-local config,
  and `.git/worktrees` administration; `submodule` (gitlinks are preserved in
  trees but never followed); `sparse-checkout` as a command — sparse hydration is
  an internal optimisation, not a user-facing mode
- **Inspection:** `blame`, `bisect`, `describe`, `shortlog`, `grep`,
  general `rev-list`, ref enumeration through `for-each-ref`, `whatchanged`;
  bounded remote discovery, merge-base, divergence, and one exact raw-ref read
  are available through the narrower methods above
- **Patches:** `apply` ★, `am`, `format-patch`, `send-email`, `cherry`
- **Maintenance binaries:** `gc`, `fsck`, `repack`, `prune`, `count-objects`,
  `verify-pack`; storage maintenance is available only through the bounded
  `maintenance()` operation above
- **Rewriting:** `filter-branch`, `replace`, `fast-import`, `fast-export`
- **Packaging:** `archive`, `bundle`
- **Mechanisms:** hooks, GPG/SSH signing, credential helpers ★, `.gitattributes`
  (no filters, no eol conversion, no merge drivers), `.mailmap`, Git LFS,
  `git://` and `ssh://` transports

## Limits

At most 1,000 SQL statements is a benchmark target. Representative statement
and returned-row costs live in `bench/`; a miss is optimization evidence and
never a runtime rejection. Operations fail only for real memory, format,
platform, corruption, CAS, or structural limits instead of truncating. Only the
argv presentation of a committed mutation is truncated, and it says so with
`truncated: true`. The per-operation caps (tree bytes, worktree scan rows, path length, journal steps)
are listed in [`architecture.md`](architecture.md).

One object is at most 48 MiB, because a read materialises it as a single buffer
inside the isolate. `add` refuses an oversized working-tree file from its stat,
before any content is read; `writeStream()` and the other loose write paths
refuse the same size; pack ingest rejects a pack holding a larger entry; and
`CHECK` constraints hold the bound on `git_objects` and
`git_pack_entries`. Every one of those failures is `E2BIG`, so cloning or
fetching a repository that contains a larger object fails instead of producing a
checkout that cannot be materialised.

Pack ingest retains at most 16 MiB for physical-offset, completion, and
delta-depth arrays. Their combined allocation is 13 bytes per physical entry,
so one pack may contain at most 1,290,555 objects. A larger declared count fails
with `E2BIG` before those arrays are allocated. Compressed pack bytes still
stream into 1 MiB SQLite rows; this metadata ceiling is not a pack-byte limit.

Every commit gets one parsed `git_commits` row, which a Durable Object stores
only below about 2 MB. A commit whose message and signature would push the row
past 2,000,000 bytes keeps them in the object instead, so such commits are
accepted. A commit whose remaining headers alone exceed that size (an author or
committer of about 2 MB, or roughly 44,000 parents) fails with `E2BIG` at loose
write and at pack ingest, so cloning a repository that contains one fails.

Two limits bite most often in ordinary use: the 2,200-byte cap on an emitted
Git path, and the 4,096-step cap on a rebase or replay journal. Revision input is
limited to 1,024 code units and 32 total `^`/`~` traversals. Divergence retains at
most 50,000 commits and 32 MiB. A raw-ref name and returned target are each at
most 1,024 UTF-8 bytes.

Status formatting accepts at most 65,536 output records and 16 MiB of encoded
output, with a separate 16 MiB retained-string budget. It rejects the first
excess with `E2BIG` and never truncates.

One shared store has at most 1,024 checkouts. A checkout root is at most 4,096
UTF-8 bytes, raw `HEAD` is at most 1,024 bytes, and one complete checkout listing
retains at most 6 MiB.

One repository admits at most 16 simultaneous scratch-index names, each at most
255 UTF-8 bytes. A scratch callback is synchronous and cannot escape its owning
transaction. `writeTree()` admits at most 10,000 entries in one materialized
tree object. Cumulative path bytes, serialized-tree bytes, and tree-object count
are diagnostics; the live directory stack is bounded by the per-tree entry cap,
and objects flush through fixed batches. `commitTree()` accepts at most two
ordered parents and eight cumulative revision traversals. Recursive `lsTree()`
returns at most 10,000 rows. Snapshot replay inherits the 1,000-entry and
200,000-source-row integration caps. Text merges separately cap one input at 8
MiB, total input at 24 MiB, output at 32 MiB, and algorithm working memory at 64
MiB. There is no global operation byte ledger.

## Path and ordering rules

- Pathspecs for add, rm, reset, checkout/restore, clean, status, diff, and
  `lsFiles({ paths })` accept bounded default `*`, `?`, bracket-class, and `**`
  globs. Wildcards cross `/`. As in Git, a pathspec selects the path of exactly
  that name and everything below it before it is read as a pattern, and a pattern
  with an unclosed `[` selects nothing else. No operation accepts `:(exclude)`, `:(icase)`,
  or leading `:/` magic.
- Paths order by UTF-8 bytes, matching Git and SQLite `BINARY` — never by
  JavaScript string comparison.

## Reference workload coverage

What the ★ marks add up to. Anything the workload issues that is not named below
is already served by the surface as it stands: clone by branch, add / rm / reset /
checkout / clean, commit, status (v1 and short, including unmerged rows and NUL
framing), merge `--ff-only`, rebase with continue and abort plus index-stage
conflict resolution, branch create and delete, remote add / remove / list, fetch
of one branch, typed multi-ref fetch and push, atomic checkpoint transport,
remote discovery, linked-checkout add / list / remove / prune, caller-selected
divergence, offline raw-ref reads, and every local read the agent makes. The
consumer adapter is outside this package.

### Remaining workload gaps

| Missing | What issues it |
|---|---|
| `diff --name-status -z` | NUL-framed status and path fields, including rename pairs, read by the consumer; `diffSummary()` has the data but the strict argv runner does not frame it |
| `worktree repair` / `unlock` | the broader Git-layout recovery and lock lifecycle; the SQLite-native admission path has no pointer or lock state to repair |

### Adaptable — the capability exists under another shape

| Git spelling | kompjutr route |
|---|---|
| `config --global user.name` / `user.email` | the binding's `defaultIdentity`, or repository-scoped `configSet()` |
| `-c credential.helper=…` per command | `onAuth` or `headers` on the operation |
| `log --format=…`, `log -1 --format=%s` | format `CommitView[]` in the caller |
| `log <a>..<b>` | walk from the tip and stop at the base oid |
| `ls-files --error-unmatch <path>` | membership test against `lsFiles()` |
| `ls-tree -r <ref>` | recurse with `lsTree()`, or read the tree through `lsFiles({ ref })` |
| `rev-parse --verify --quiet <rev>` / `cat-file -e <rev>:<path>` | `tryRevParse()` returns the oid or `undefined` for semantic absence |
| `GIT_INDEX_FILE=<throwaway> read-tree` / `add -A` / `write-tree` / `commit-tree` | one synchronous `withScratchIndex()` callback; it returns the detached snapshot OID without changing the checkout index, worktree, HEAD, refs, reflogs, tracker, or operation journal; the trees and files that `writeTree()` names get a new maintenance grace period |
| `diff --binary --full-index <snap>^ <snap>` then `apply --3way --cached` | `scratch.replaySnapshot({ snapshot, onto })` while the snapshot and new tip share one object store; no textual patch crosses the process boundary |
| `update-ref <ref> <new> <old>` / guarded `-d` | `updateRef({ ref, value, expected })` / `updateRef({ ref, delete: true, expected })`; a stale direct target throws `ESTALEHEAD` |
| `reset --hard FETCH_HEAD` | `reset({ ref: fetch().fetchHead, hard: true })` |
| `branch -m main` | `branchRename({ newName: "main" })` |
| `push -u origin main` | `push()` then `configSet("branch.main.remote"/"…merge")` |
| `symbolic-ref -q HEAD` | `currentBranch({ fullname: true })` |
| `symbolic-ref -q refs/remotes/origin/HEAD` | `readRef({ ref: "refs/remotes/origin/HEAD" })` |
| `rev-list --left-right --count <current>...<upstream>` | `divergence({ current, upstream })` |

Credential helpers stay out of scope — `onAuth` covers what this workload needs
from them. The typed checkout lifecycle covers session creation and teardown;
Git's administrative `repair` and `unlock` shapes have no SQLite-native state to
operate on. Textual patch interchange has no current caller. Remote discovery
and branch-plus-checkpoint transport use `lsRemote()`, mapped `fetch()`, and
mapped `push()` directly.

---

The gaps in this document are ranked by severity in
[`../backlog/README.md`](../backlog/README.md#git-parity-tiers).
