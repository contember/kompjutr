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
- `bash -c SCRIPT [NAME [ARG]…]` and `sh -c`: a nested shell that inherits the
  directory, the exported variables, and stdin. Both are this shell; `sh` does
  not imitate dash. Agents use the form mostly under `timeout` and `xargs`,
  which take one command: about 1 % of the shell calls measured on agent
  transcripts. Running a script file stays refused; `bash -c "$(cat FILE)"`
  covers it.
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

The real failure is a run that does not end. `while true; do :; done` or a
recursive function would hold the Durable Object's single thread until the
isolate's CPU limit kills the request, or overflow the JavaScript stack. Either
way the run's output is lost and other work queued on the object fails, where a
clean exit 2 keeps both. The bounds below name those failures, and nothing
else is counted.

- **One iteration budget per run: 10,000.** Subshells, pipeline stages, and
  command substitutions share it, and the first excess fails the run with
  exit 2, naming the construct. It is charged:
  - once per `for` iteration;
  - once per return to a `while` or `until` condition after its first run,
    whether the body ran or `continue` in the condition skipped it. A loop of
    N body passes therefore costs N, so `while read` over 10,000 lines fits
    exactly as `for` over 10,000 words does;
  - once per `bash -c` or `sh -c`, at its start;
  - once per function call, at call entry, before the definition's
    redirections expand. Depth alone does not bound fan-out:
    `f() { [ "$1" -lt 15 ] && { f $(($1+1)); f $(($1+1)); }; }` stays 48
    levels deep and makes 65,535 calls.

  The value is the argv ceiling that `for` already used. A body that calls a
  function pays for the pass and the call, so `while read l; do helper "$l";
  done` handles 5,000 lines. Measured under Node, 10,000 cheap passes take
  about 0.1 s and 10,000 passes with a substitution and a pipe about 0.3 s, far
  inside a request's CPU limit.
- **Dynamic nesting: 64 levels.** One counter on the executor frame grows by
  one for each compound command entered, each command substitution, each
  function call (at entry, as above), each nested shell, and each command another command runs
  through `context.invoke` (`env`, `timeout`, `xargs`, `find -exec`, `type`).
  Reaching 64 fails the run with exit 2 instead of overflowing the stack.
  - Without functions or invocations, dynamic depth is at most the static
    depth the parser already caps at 64, so those scripts are unaffected.
    `env env … echo` chains change: today a chain of 1,500 runs and one of
    2,000 throws a `RangeError`; with the cap, any chain past 64 fails
    cleanly with exit 2.
  - `${…}` and `$((…))` are not counted dynamically. Within one word they
    stay under the parser's 64 levels, and arithmetic keeps its own bounds
    (160 levels of nesting, 128 of variable recursion). Each sits on top of
    the dynamic depth at the point it expands.
  - The witness stacks the worst cases together: recursion to the dynamic cap
    through the costliest kind of level, with a word at the innermost level
    that nests `${…}` to the parser's cap and arithmetic to its cap. It runs
    under Node and under workerd, and must finish without a `RangeError`.
    Headroom is checked once by running the same script with the cap doubled
    to 128 in a scratch build, under both runtimes; if that fails, the cap
    goes down. Measured (`tests/shell/stack.test.ts`; the scratch builds
    patched only the cap):
    - Each witness parameter sits at its limit, and one more fails cleanly:
      16 calls of four levels each (call, body group, `if`, substitution),
      `${…}` nested 60 deep, and arithmetic through a 128-variable chain
      ending in 32 parentheses.
    - An invocation chain is the costliest level. Under Node, `env` chains
      overflow between 1,000 and 1,500 levels. Calls, substitutions, and
      pipeline stages suspend at each `await`, so 9,000 recursive calls do not
      overflow.
    - Under Node the composite needs 480 KB of stack, the same as its
      arithmetic alone, at cap 64 and at cap 128. The default is 984 KB.
      `env` at cap 64 needs about 150 KB.
    - Both witnesses pass at caps 128, 256, and 512 under Node and under
      workerd, so the cap of 64 keeps at least eight times headroom.
  - `f() { f; }` reaches the cap after about 32 calls (the call and its body
    group). Bash has no default limit (`FUNCNEST` is unset) and crashes much
    deeper; this is a deliberate divergence.
- **`read` holds at most one record.** `read` takes bytes from the stage's
  shared stdin cursor through a method of its own. It reads up to its
  delimiter (newline, `-d`, or the `-n`/`-N` count of characters, which are
  bytes outside a UTF-8 locale) and hands the unread rest back to the cursor,
  over a file, pipe, here-document, or caller stdin alike. Bash gets the same
  effect by reading a pipe one byte at a time. Other readers keep today's
  behaviour, so `{ head -1; cat; }` over a pipe still loses what `head`
  read ahead, as in Bash.
  - The bytes held while looking for the delimiter are reserved against
    `maxRetainedBytes`. A record that does not fit fails the run with exit 2
    and is never truncated. Assigned values are reserved like any other
    binding.
  - The cost is linear in the bytes consumed, because the unread rest is a
    view and not a copy.
  - `read` has no budget of its own: in a loop, each `read` belongs to a pass
    the loop pays for. At end of input it returns 1, so `while read` ends
    with its input.
- **`sleep` totals 60 seconds per run.** The cap was per call, so a polling
  loop could wait 10,000 times as long. It now counts the time every `sleep`
  of the run actually waited: a `sleep` that `timeout` stops early counts only
  the part it slept. A `sleep` whose interval would pass the total fails with
  status 1 and its diagnostic, as an over-long `sleep` does today, and the
  script continues.

Each pass is still bounded by the operation, retained-byte, and output limits.
A run's CPU is therefore at most 10,000 passes times the work of one pass. Pure
string or arithmetic work within a pass has no step count;
[backlog 111](../backlog/111-bound-interpreter-cpu-and-regex-backtracking.md)
holds that decision. `while` adds no new class of cost here:
`for i in {1..10000}` already reached the same product.

Commands that inspect names must see functions. So `unset NAME` removes a
function when no variable has that name, `unset -f` removes one explicitly,
and `type -t` and `command -v` report functions as Bash does. A form whose
output Bash builds from the function's source (`type f`, `command -V f`, and
`declare -f`) is refused. `type` and `command` are registry commands, so
`CommandContext` gains a read-only view of the function names defined at the
moment of the call. `sleep` reads the run's remaining wait from a run-wide
ledger on the same context. `$FUNCNAME` is an
array in Bash and is refused with the other computed names. A function body
starts outside every loop, so `break` there fails as in Bash.

These forms stay rejected:

- `select`, `coproc`, and `time`.
- `((…))` and `for ((…))`. The budget would bound them, but they are outside
  the approved scope.
- `read -a` (arrays), `-t` (time), `-u` (descriptors), and `-e`/`-i`
  (readline).
- `set --`, `$0`, `$$`, `$!`, and `$-`.
- `bash FILE`, `sh FILE`, and a script on their stdin.
- Operators on `$@` and `$*` (`${@:2}`).
- Prefix assignments before a function call.
- The options and listing form of `local`.
- Function names that are reserved words or executor builtins (`read`, `set`,
  `local`, `return`, …).
- `$FUNCNAME`, `declare -f`, and `type f` or `command -V f` for a function.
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
  `parity-awk*`, `parity-bash-while`, `parity-bash-functions`,
  `parity-bash-nested`, and `parity-bash-read`, with their local companions for refusals and cost.
  `loops` pins the iteration budget, the nesting cap, and the `read`
  reservation; `stack` is the stack witness above.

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
