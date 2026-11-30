---
id: 0027
title: Widen the shell to compound syntax and text tools
status: accepted
date: 2026-09-28
---

# 0027 — Widen the shell to compound syntax and text tools

## Context

[ADR-0019](0019-admit-a-bounded-posix-shell-surface.md) admitted a finite
surface and kept substitution, compound control flow, and assignment rejected
until each had a bounded execution design. A probe of common agent command
lines found three kinds of gap:

- Silent or misleading word handling: `~` stayed literal with status 0, a bare
  `{}` failed as a command group (breaking `xargs -I{}`), and `&>` failed as
  background execution.
- Rejected syntax that agents write constantly: `$( … )`, `for … in`, `if`,
  `( cd x && … )`, `NAME=value cmd`, `$?`.
- Missing tools: `cut`, `tr`, `sort -k`, `ln`, `chmod`, `du`, `tree`, `patch`,
  `jq`, `awk`, `find -exec`, and others.

The parity gate compares against the binaries on the test host. That host
ships uutils coreutils 0.2.2, mawk 1.3.4, jq 1.8.1, and GNU patch 2.8.

## Decision

We widen the admitted surface. Each form stays under ADR-0019's parity gate and
ADR-0018's bounded execution:

- Words: `~` and `~/…` expand from the run's `HOME`; `~user` is refused. A bare
  `{}`, `{`, or `}` that is not a group delimiter is an ordinary word. Brace
  expansion (`{a,b}`, `{1..3}`) generates fields under the argv ceiling.
  `&>` and `&>>` bind stdout and stderr to one file.
- Pure expansion syntax, which runs no loop: `$(( … ))` with Bash's 64-bit
  integer arithmetic; the `${…}` pattern operators (`#`, `##`, `%`, `%%`, `/`,
  `//`, `/#`, `/%`), substrings (`${NAME:offset:length}`), and case changes
  (`^`, `^^`, `,`, `,,`); and `$'…'`. Their cost is bounded by the expression
  and the value: a pattern operator runs one regex search per match (only the
  shortest suffix tries each start), a variable that names itself in
  arithmetic stops after 128 levels with Bash's recursion error, and
  arithmetic nested deeper than 160 levels is refused, which keeps the
  evaluator off the JavaScript stack limit. Arrays stay out, so `name[…]` in arithmetic is refused
  rather than read as 0. So are escapes above `\x7f` in `$'…'`: Bash writes a
  raw byte, which a JavaScript string cannot hold, or decodes by a locale the
  parser cannot see.
- Compound commands: `( … )` runs with its own cwd and environment copy;
  `{ …; }` groups with shared redirections; `if/elif/else/fi`;
  `for NAME [in WORDS]; do … done`; `while` and `until`; and `case … esac`
  with `;;`, `;&`, and `;;&`, which visits each item at most once.
- Shell functions: `NAME() BODY` and `function NAME [()] BODY`, where the body
  is any compound command and may carry redirections applied at every call.
  A call binds `$1`…, `${10}`…, `$#`, `$@`, and `$*`; `shift`, `return`, and
  `local` (dynamically scoped, as in Bash) work inside it. Outside a function
  there are no positional parameters (`$#` is 0). A function shadows a
  registry command of the same name, as in Bash.
- `read [-r] [-s] [-d DELIM] [-n N] [-N N] [-p PROMPT] [NAME…]`, with
  `IFS=VALUE read …` binding `IFS` for that `read` only.
- The bound on all of these is in [Bounding loops, calls, and reads](#bounding-loops-calls-and-reads).
- Every stage of a multi-stage pipeline runs as a subshell copy, as in Bash:
  a `cd` or assignment inside a stage does not reach the caller.
- `$?`, `set -e`, and `set -o pipefail`.
- Command substitution `$( … )` and backquotes. The inner output is retained
  against `maxRetainedBytes` and shares the run's operation budget.
- `NAME=value`, `NAME=value cmd`, `export`, and `unset`, over a per-run
  environment copied from the frozen snapshot.
- New commands and options, each listed in
  [the shell reference](../reference/shell.md).
- Interpreters without unbounded loops: `awk` has no `while`, `do`, or C-style
  `for`; `jq` has no `while`, `until`, or unbounded `range`/`repeat`.
- `sleep` waits for real, capped so one run stays inside one request. `date`
  reads `ShellOptions.now`. `mktemp` names come from `crypto.getRandomValues`.
- **The parity reference is the installed toolchain.** Tests compare against
  whatever `bash` finds on PATH; for coreutils that is uutils, for `awk` mawk.
- Two divergences are deliberate. `jq` regexes run on a linear-time VM, so
  where Oniguruma gives up at its retry limit, `jq` here returns the real
  result. `awk`'s `for (k in a)` visits keys in insertion order, not mawk's
  hash order; scripts that depend on hash order are already unportable.
- **Clean room for GPL tools.** Implementations of GNU tools (bash, coreutils,
  patch, diffutils) and of mawk come only from observable behaviour, manuals,
  and our own tests, never from their sources. MIT-licensed code (uutils, jq)
  may be adapted and is credited in `LICENSE`.

## Bounding loops, calls, and reads

The real failure is a run that does not end. `while true; do :; done` or
`f() { f; f; }; f` would hold the Durable Object's single thread until the
isolate's CPU limit kills the request. That discards the run's output and
fails other work queued on the object, where a clean exit 2 keeps both. Three
bounds name that failure, and nothing else is counted.

- **One iteration budget per run: 10,000.** It is charged once per `for`
  iteration, once per `while` or `until` body pass, and once per function
  call. Subshells, pipeline stages, and command substitutions share it. The
  first excess fails the run with exit 2 and names the construct. The value
  is the argv ceiling, which `for` already used, so `while read` processes as
  many lines as `for` processes words.
  - Calls are charged because depth alone does not bound fan-out:
    `f() { f; f; }` within 32 levels is 2^32 calls.
  - A loop condition is not charged. After the first pass, every condition
    run follows a body pass, so one loop runs at most passes + 1 conditions.
- **Dynamic nesting: 64 levels.** One counter on the executor frame grows by
  one for each compound command entered and each command substitution. A
  function body is a compound command, so every call adds at least one level.
  - Without functions, dynamic depth equals static depth, which the parser
    already caps at 64. Only recursion can reach the dynamic cap.
  - The cap fails the run with exit 2 rather than overflowing the JavaScript
    stack. Under Node's default stack, the deepest nesting that still runs is
    312 levels for `$( … )`, 420 for `for`, and 461 to 642 for the other
    compound commands. So 64 keeps at least 4.8 times headroom.
  - `f() { if …; then f; fi; }` costs 2 levels per call, so recursion reaches
    32 calls deep. Bash has no default limit (`FUNCNEST` is unset) and crashes
    much deeper; this is a deliberate divergence.
  - A witness recurses to the cap through each kind of level and must not
    raise a `RangeError`. If a call turns out to cost more stack than an
    inline level, it counts as more than one level.
- **`read` holds at most one record.** `read` takes bytes from the stage's
  shared stdin cursor up to its delimiter (newline, `-d`, or the `-n`/`-N`
  count). It hands the unread rest back to the cursor over a file, pipe,
  here-document, or caller stdin alike. Bash gets the same effect by reading a
  pipe one byte at a time.
  - The bytes held while looking for the delimiter are reserved against
    `maxRetainedBytes`. A record that does not fit fails the run with exit 2
    and is never truncated. Assigned values are reserved like any other
    binding.
  - The cost is linear in the bytes consumed, because the unread rest is a
    view and not a copy.
  - `read` has no budget of its own: in a loop, each `read` belongs to a pass
    the loop has already paid for. At end of input it returns 1, so
    `while read` ends with its input.

Each pass is still bounded by the operation, retained-byte, and output limits.
A run's CPU is therefore at most 10,000 passes times the work of one pass. Pure
string or arithmetic work within a pass has no step count;
[backlog 111](../backlog/111-bound-interpreter-cpu-and-regex-backtracking.md)
holds that decision. `while` adds no new class of cost here:
`for i in {1..10000}` already reached the same product.

These forms stay rejected:

- `select`, `coproc`, and `time`.
- `((…))` and `for ((…))`. The budget would bound them, but they are outside
  the approved scope.
- `read -a` (arrays), `-t` (time), `-u` (descriptors), and `-e`/`-i`
  (readline).
- `set --`, `$0`, `$$`, `$!`, and `$-`.
- Operators on `$@` and `$*` (`${@:2}`).
- Prefix assignments before a function call.
- The options and listing form of `local`.
- Function names that are reserved words or executor builtins (`read`, `set`,
  `local`, `return`, …).
- `declare`, `typeset`, `readonly`, `eval`, `source`, `trap`, and `FUNCNEST`.

## Consequences

- The shell accepts most single-shot agent scripts without a rewrite.
- Executor state grows: a mutable per-run environment, a subshell cwd, and the
  last status now travel through execution. Planning stays pure.
- Parity pins uutils and mawk output. Moving the test host to GNU coreutils or
  gawk can move expectations; the fix is to re-pin, not to normalize.
- Interpreter CPU is bounded by input size and program shape, not by a step
  count or a deadline; [backlog 111](../backlog/111-bound-interpreter-cpu-and-regex-backtracking.md)
  holds the open decision.
- Evidence: the parity suites under `tests/shell/` named `parity-bash-words`,
  `parity-bash-compound`, `parity-bash-substitution`, `parity-bash-arithmetic`,
  `parity-bash-parameter-operators`, `parity-bash-case`, `parity-columns-*`,
  `parity-options-*`, `parity-links`, `parity-tree`, `parity-system`,
  `parity-find`, `parity-bash-diff-recursive`, `parity-patch`, `parity-jq*`,
  and `parity-awk*`, with their local companions for refusals and cost.

## Alternatives considered

- **Keep ADR-0019's boundary.** Lost: the rejected forms are the most common
  failures in the agent probe, and each now has a bounded design.
- **Keep `while`, `read`, and functions rejected.** Lost: `while read` and small
  helper functions are the most common remaining refusals in agent scripts,
  and the budget above names the real failure, a run that does not end
  (ADR-0005).
- **A wall-clock deadline instead of the budget.** Lost: a run's result would
  depend on machine load, so the same script could pass or fail. Backlog 111
  keeps the deadline open for CPU within a pass.
- **Separate budgets for loops and calls.** Lost: two numbers for one failure.
- **A Bash-style `FUNCNEST` cap on function calls.** Lost: it does not bound
  the stack, because each body may nest 64 more levels. The dynamic counter
  measures what the stack actually holds.
- **Compare against GNU coreutils through a PATH shim.** Lost: the user chose
  the installed toolchain as the reference.
