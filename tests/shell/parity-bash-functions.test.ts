// Shell functions are compared with Bash under the controlled environment in
// shell-parity.ts: definition forms, positional parameters, return, local,
// shift, unset -f, redirections on a definition, and lookup. The recursion
// and call bounds are pinned in loops.test.ts.

import { describe, expect, it } from "vitest";

import { agreeWithBash, compareWithBash, REAL_BASH } from "../helpers/shell-parity.js";

// The harness admits only explicit names; Bash and kompjutr both export them.
const ENV = { a: "", b: "", f: "", i: "", x: "", y: "" };

async function compare(source: string): Promise<void> {
  agreeWithBash(await compareWithBash(source, { tree: { "a.txt": "a\n" }, env: ENV }));
}

describe("the functions parity suite has something to compare against", () => {
  it("found GNU bash", () => {
    expect(REAL_BASH).toBe(true);
  });
});

describe.skipIf(!REAL_BASH)("functions match Bash", () => {
  it("define and call in every form", async () => {
    await compare("function f ( echo s ); f; function h ( ) { echo h; }; h");
    await compare('f() { echo "[$1|$2|$#]"; }; f a "b c"; f');
    await compare('function g { echo g "$@"; }; g 1 2; function h() { echo h; }; h');
    await compare("f() if true; then echo iff; fi; f");
    await compare('f() ( x=in; echo $x ); f; echo "[$x]"');
    await compare("f()\n{\n  echo multi\n}\nf");
    await compare("f() { echo one; }; f() { echo two; }; f");
    await compare("f() for x in 1 2; do echo $x; done; f");
    await compare("f() while false; do :; done; f; echo st=$?");
  });

  it("expand positional parameters as Bash does", async () => {
    await compare('f(){ for x; do echo "<$x>"; done; }; f a "b c" ""');
    await compare(
      'f(){ echo "$@"; echo "$*"; printf "(%s)" "$@"; echo; printf "(%s)" "$*"; echo; printf "(%s)" $@; echo; }; f "a b" "" c',
    );
    await compare('f(){ printf "(%s)" "x$@y"; echo; }; f; f 1; f 1 2');
    await compare(
      `f(){ echo "\${10}" "\${1:-d}" "\${#1}" "\${2-unset}"; }; f abc 2 3 4 5 6 7 8 9 ten`,
    );
    await compare(`f(){ echo "$#" "\${#}" "$1$2"; }; f x y; echo "[$1][$#]"`);
    await compare('f(){ g "$@"; }; g(){ echo "$# $2"; }; f a "b c"');
    await compare('f(){ for x do echo "$x"; done; }; f p q');
  });

  it("refuse to assign a positional parameter", async () => {
    await compare(`echo \${1:=x}; echo after`);
    await compare(`f(){ echo \${2=y}; echo in; }; f; echo after`);
  });

  it("return statuses as Bash does", async () => {
    await compare("f(){ g; echo f$?; }; g(){ return 3; }; f; echo $?");
    await compare("f(){ (exit 4); }; f; echo $?");
    await compare("f(){ return 300; }; f; echo $?; g(){ false; return; }; g; echo $?");
    await compare("f(){ for i in 1 2 3; do return 7; done; }; f; echo $?");
    await compare("f(){ while :; do return 5; done; echo no; }; f; echo $?");
    await compare("return 3; echo after $?");
    await compare("f(){ exit 4; }; f; echo no");
    await compare("f(){ return 1 2; }; f; echo no");
    await compare("f(){ return x; }; f; echo $?");
    await compare("f(){ echo $(return 3; echo no); echo $?; }; f");
  });

  it("scope local variables to the call", async () => {
    await compare('f() { local a=$1 b=$2; echo "[$a][$b]"; }; f "p q" r');
    await compare(`f() { local x="$@"; echo "[$x][\${b-u}]"; }; f a b=2`);
    await compare(`f() { local x=1; local x; echo "[\${x-u}]"; }; f`);
    await compare(
      `f() { local x=1; ( local x; echo "[\${x-u}]"; local y=2; local y; echo $y ); local y; echo "[\${y-u}]"; }; y=out; f; echo $y`,
    );
    await compare('f(){ local x=1; g; echo "f:$x"; }; g(){ x=2; }; f; echo "top:[$x]"');
    await compare(`x=1; f(){ local x; echo "[\${x-unset}]"; x=3; }; f; echo $x`);
    await compare('x=out; f(){ local x=in; g; }; g(){ echo "$x"; }; f; echo $x');
    await compare("local x=1; echo st=$?");
    await compare('f(){ local a=1 b; b=2; echo "$a$b"; }; f; echo "[$a$b]"');
    await compare("f(){ local x=1; local x=2; echo $x; }; f");
  });

  it("shift positional parameters", async () => {
    await compare('f(){ shift; echo "$@"; shift 2; echo $? "$@"; }; f a b c');
    await compare('f(){ shift 0; echo "$1"; shift x; echo st=$?; }; f a');
    await compare("f(){ shift 1 2; echo no; }; f a b c");
  });

  it("unset a function, or a variable before a function", async () => {
    await compare("f(){ :; }; x=1; unset x f; f; echo $?");
    await compare("f(){ echo f; }; f=1; unset f; f; unset f; f; echo $?");
    await compare("f(){ echo f; }; unset -f f; f; echo $?");
  });

  it("apply a definition's redirections at every call", async () => {
    await compare("f() { echo in; } > /dev/null; f; echo out");
    await compare('f() { echo "$1"; } > out-$1.txt; f a; f b; cat out-a.txt out-b.txt');
    await compare("f() { cat; } < a.txt; f");
  });

  it("take part in pipelines, substitutions, and control flow", async () => {
    await compare("f(){ echo hi; }; f | tr a-z A-Z; echo $(f)x");
    await compare("cat(){ echo mine; }; cat x");
    await compare('f() { echo $1; f2 "x$1"; }; f2(){ echo "two $1"; }; f a');
    await compare("f(){ break; }; for i in 1 2; do f; echo $i; done");
    await compare("f(){ false; }; set -e; f || echo handled; f; echo no");
    await compare("f(){ false; echo still; }; set -e; f && echo yes");
    await compare("f(){ nosuch; }; f");
  });

  it("are found by type -t and command -v", async () => {
    await compare("f(){ :; }; type -t f; command -v f; type -t cat; command -v if");
    await compare("f(){ :; }; unset -f f; type -t f; echo st=$?");
  });
});
