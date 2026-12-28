# @kompjutr/do shell — a command is a query

`@kompjutr/do/shell`: a bash-shaped surface over `Filesystem`. Every other virtual
shell implements a command as a loop over a tree — `readdir`, `readFile` each
hit, filter in JS — which is one statement per file. Here a command compiles to
a bounded query: `find -name` is one `glob`, `grep -rl` on a literal is one
`discoverFilesContaining`, `ls` is one `readdir`, `head -20` is one `readRange`.

`../../../../docs/reference/shell.md` is the current specification. Historical
measurements and rationale are in `../../../../docs/archive/plans/shell.md`; read §5.1 there before
"fixing" ignore-file handling.

## Pipeline

```
parse/    source → quote-aware AST: literal, glob, parameter, `${…}` operator,
          and command-substitution word parts. A substitution's list is parsed
          while its word is read; `nesting.ts` bounds how deep source nests.
          A newline is a token; here-document bodies are read after their line.
plan/     AST → Plan. Pure: imports nothing from ../fs/. Braces are marked,
          static tildes and other static refusals are checked, and a
          substitution's list is planned, so nothing runs before a refusal.
          Globs, parameters, and substitutions stay marked.
exec/     Plan → result. Expands words (`arguments.ts`, `expansion/`) in Bash's
          order, runs substitutions as subshells, and globs through BoundedFs.
          Pull-based, so a consumer that stops pulling stops the source.
commands/ the registry: printf, echo, exit, test, tail, xargs, basename/dirname,
          read/list/file/text families, and search/ (grep, rg, one engine)
```

Keep `plan/` free of filesystem imports — that is what makes every rewrite
testable without a database. Anything needing the filesystem is *marked* in the
plan and performed by the executor.

## Rules

- **`git` is not in the registry, deliberately.** Consumers inject it through
  `ShellOptions.commands`. This directory must never import `@kompjutr/git`.
- **Every filesystem call goes through `BoundedFs`.** It counts calls against
  `maxOperations` (default 10,000). Do not hand a command the raw `Filesystem` —
  the set of things a command can do to the database stays visible in one file.
- **Resolve an operand with `resolve` (`exec/files/directory.ts`), when its turn comes.**
  It returns a canonical path, or an unreachable one that every `BoundedFs` call refuses.
  `resolveOutput` is for a file to write, `resolveName` for a command that looks at a
  trailing slash itself: it does not refuse `f/`.
  Never join an operand to `context.cwd`: that is `$PWD`, text for `pwd`, `cd` and
  messages. A `BoundedFs` method that can move or remove a directory calls `settle()`
  before it and updates `residences` after it
  ([ADR-0034](../../../../docs/decisions/0034-keep-the-shell-in-a-directory-not-at-a-path.md)).
- **Bounds are the executor's job, not the caller's discipline.** An agent that
  forgets `| head` must still get a bounded result. Defaults: 1 MB each for
  stdout and stderr, 10,000 operations, 1.5 MB per read statement, and 16 MiB
  of live shell-owned intermediate bytes. Expanded argv also has a 10,000-entry
  ceiling and its UTF-8 bytes use the retained budget. Loop passes and
  function calls share one 10,000 budget per run, and run-time nesting stops
  at 64 levels (ADR-0027); a new looping or recursing construct charges both.
  Reserve before retaining and release when ownership ends; semantic input
  fails rather than truncates.
- **Parameter expansion is an execution concern.** Preserve ordered word parts
  and quote context through parse and plan. Unquoted values use fixed
  default-IFS splitting and pathname expansion, so a script may not change
  `IFS`; only `IFS=… read` splits its one record differently. Do not make
  planning depend on env or the filesystem.
- **Shell variables layer over the frozen env snapshot.** `exec/compound/state.ts`
  holds one run's variables; only exported names reach `CommandContext.env`,
  a subshell or pipeline stage works on a copy, and the caller's snapshot is
  never mutated. Every binding is reserved against the retained budget.
- **A command substitution is a subshell sharing the run's budgets.** Its
  stdout is captured under `maxRetainedBytes` (overflow fails, never
  truncates), its stderr follows the expanding command's current binding, and
  each one sets `$?`. `$?` of a command that expands to no name is its last
  substitution's status.
- **`bash -c` is a new shell in the same run.** `exec/compound/script.ts` gives
  it fresh state, the caller's budgets, and the invoking context's `fs` and
  `signal`, so `timeout` stops it. Reach it only through `context.runScript`.
- **`operations` in `RunResult` is the metric that matters.** A change that
  makes output prettier and raises the operation count is a regression.
- **A trailing `head -N` publishes a demand hint and remains a stage.** Paged
  listings size their first page from it; searches use fixed full pages after
  measurement showed that sparse matches make small discovery pages costlier.
  Do not change either policy without re-measuring.
- **`grep` and `rg` are the real flags and the real output.** Their behaviour is
  not a matter of opinion — it is pinned by differential tests against the
  installed binaries. See `tests/CLAUDE.md`.
- **Bash parity gates additions to the shell surface.** Compare admitted syntax
  and built-ins byte-for-byte against Bash. Pin an intentional divergence as an
  explicit local refusal; never weaken the comparison. See
  [ADR-0019](../../../../docs/decisions/0019-admit-a-bounded-posix-shell-surface.md).
