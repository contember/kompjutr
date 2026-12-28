// `bash -c` compared with Bash under the controlled environment in
// shell-parity.ts: positional parameters, what the new shell inherits, option
// words, statuses, diagnostics, and how it shares stdin with its caller.
// `sh` runs the same shell here; on the test host it may be dash, so its local
// pins and the refusals and bounds are in nested-shell.test.ts.

import { describe, expect, it } from "vitest";

import { agreeWithBash, compareWithBash, REAL_BASH } from "../helpers/shell-parity.js";

const ENV = { x: "", y: "", S: "" };
const TREE = { "f.txt": "a\nb\nc\n", "d/g.txt": "g\n" };

async function compare(source: string): Promise<void> {
  agreeWithBash(await compareWithBash(source, { tree: TREE, env: ENV }));
}

describe("the nested-shell parity suite has something to compare against", () => {
  it("found GNU bash", () => {
    expect(REAL_BASH).toBe(true);
  });
});

describe.skipIf(!REAL_BASH)("bash -c matches Bash", () => {
  it.each([
    `bash -c 'echo "$1|$2|$#"' name a "b c" d`,
    `bash -c 'printf "(%s)" "$@"; shift; echo "$*"' _ a "b c" ""`,
    `bash -c 'echo $#; for i; do echo $i; done'`,
    `bash -c 'echo one
echo two; nope'`,
    "bash -c ''; echo $?",
    'x="echo built"; bash -c "$x"',
  ])("runs the script with its parameters: %j", compare);

  it.each([
    "y=1; x=$y; bash -c 'echo [$x]'; export x; bash -c 'echo [$x]'; x=2 bash -c 'echo [$x]'; echo $x",
    "f() { echo f; }; bash -c 'f'; echo $?",
    "bash -c 'cd d; cat g.txt; x=in'; cat f.txt; echo [$x]",
    "cd d && bash -c 'cat g.txt; cat ../f.txt'",
    // Node's pipes are sockets, over which Bash reads bashrc, and that leaves a status behind.
    "false; bash --norc -c 'echo $?'",
    "set -e; bash -c 'false; echo on'; bash -c 'exit 4'; echo no",
    "set -u; bash -c 'echo [$1]'; set -o pipefail; bash -c 'false | true'; echo $?",
    "f() { bash -c 'echo $1 $#' _ in; echo $1; }; f out",
    "for x in 1 2; do bash -c 'break; echo $?'; done",
  ])("inherits the directory and exported variables, nothing else: %j", compare);

  it.each([
    "bash -ec 'false; echo no'; echo $?",
    "bash -c -e 'false; echo no'; echo $?",
    "bash -euo pipefail -c 'false | true; echo no'; echo $?",
    "bash -o pipefail -c 'false | true'; echo $?",
    "bash -e +e -c 'false; echo on'",
    "bash -uc 'echo $nosuch; echo no'; echo $?",
    "bash -c -- 'echo hi'",
    "bash -lc 'echo hi'",
    "bash --norc --noprofile -c 'echo hi'",
    "bash -c; echo $?",
  ])("takes options: %j", compare);

  it.each([
    "bash -c 'exit 3'; echo $?",
    "bash -c 'exit 3' || echo failed",
    "if bash -c 'false'; then echo y; else echo n; fi",
    "bash -c 'return 3; echo $?'",
    "bash -c 'nope'; echo $?",
    "bash -c 'nope' name x; echo $?",
    "bash -c 'f() { nope; }; f' name",
    "bash -c 'echo $(nope)' name",
    "x=$(bash -c 'echo a; exit 5'); echo $? $x",
    "! bash -c 'exit 1'; echo $?",
  ])("ends only itself, and names $0 in diagnostics: %j", compare);

  it.each([
    "printf 'a\\nb\\nc\\n' | bash -c 'read x; echo got $x; cat'",
    "printf 'a\\nb\\n' | { bash -c 'read x; echo got $x'; cat; }",
    "{ bash -c 'read x; echo got $x'; cat; } < f.txt",
    "{ bash -c 'head -1'; cat; } < f.txt",
    "bash -c 'head -1; cat' < f.txt",
    "while read x; do bash -c 'echo $1' _ $x; done < f.txt",
    "while read x; do bash -c 'read y; echo $1 $y' _ $x; done < f.txt",
    "bash -c 'cat; echo d >> f.txt; cat' < f.txt",
    "{ bash -c 'cat; echo d >> f.txt; cat'; cat; } < f.txt",
    "env bash -c 'cat; echo d >> f.txt; cat' < f.txt",
    "command bash -c 'cat; echo d >> f.txt; cat' < f.txt",
    "timeout 9 bash -c 'cat; echo d >> f.txt; cat' < f.txt",
    "timeout 9 bash -c 'echo longer-text > f.txt; cat' < f.txt",
    "{ timeout 0.6 bash -c 'read x; echo $x; sleep 2'; echo $?; cat; } < f.txt",
    "{ timeout 0.6 bash -c 'bash -c \"read x; sleep 2\"'; echo $?; cat; } < f.txt",
    "printf 'a\\nb\\n' | { timeout 0.6 bash -c 'read x; echo $x; sleep 2'; cat; }",
    "{ timeout 0.6 bash -c 'read x; y=$(sleep 2) read z'; echo $?; cat; } < f.txt",
    "while read x; do timeout 0.6 bash -c 'read y; echo $1$y; sleep 2' _ $x; done < f.txt",
    "bash -c 'read x; echo $x' <<< here",
    "bash -c 'cat f.txt; echo z' > f.txt; cat f.txt",
    "timeout 9 bash -c 'cat f.txt; echo z' > f.txt; cat f.txt",
  ])("shares stdin and files with its caller: %j", compare);

  it.each([
    "bash -c 'echo a; nope' 2>&1 | cat",
    "bash -c 'nope; echo a' 2>/dev/null",
    "bash -c 'echo a; nope' > out.txt 2>&1; cat out.txt",
    "bash -c 'echo a; echo b' | head -1",
    "bash -c 'echo a > made.txt' | true; cat made.txt",
    "timeout 9 bash -c 'echo a > made.txt' | true; cat made.txt",
    "set -o pipefail; timeout 0.6 find f.txt -print -exec bash -c 'sleep 2; echo late > f.txt' ';' | head -1; echo $?; cat f.txt",
  ])("routes its output like a command's: %j", compare);

  it.each([
    "{ timeout 0.6 echo a && echo ok > ok.txt; } | while read x; do sleep 0.8; done; ls",
    "{ timeout 0.6 cat f.txt || echo FAILED; } | while read x; do echo $x; sleep 0.3; done",
    "set -o pipefail; timeout 0.6 echo a | { sleep 0.8; cat; }; echo $?",
    "set -o pipefail; timeout 0.6 echo a | { read x; sleep 0.8; }; echo $?",
    "set -o pipefail; timeout 0.6 bash -c 'echo a; echo b' | { read x; sleep 0.8; cat; }; echo $?",
  ])("is not timed out by a slow reader: %j", compare);

  it.each([
    "printf 'a\\nb\\n' | xargs -I{} bash -c 'echo $1-{}' _ q",
    "printf 'a b\\n' | xargs bash -c 'echo $# $1' _",
    "find . -name '*.txt' -exec bash -c 'cat \"$1\"' _ {} \\; | sort",
    "env x=1 bash -c 'echo $x'",
    "timeout 9 bash -c 'echo a; exit 3'; echo $?",
    "command bash -c 'echo a'",
    `bash -c 'bash -c "echo deep; exit 6"; echo $?'`,
    `S='echo from S'; export S; bash -c "bash -c '$S'"`,
  ])("runs under commands that run commands: %j", compare);
});
