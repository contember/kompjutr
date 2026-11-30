// `while` and `until` are compared with Bash under the controlled environment
// in shell-parity.ts: the condition, status, break and continue, redirection,
// pipelines, and `set -e`. The iteration budget is pinned in loops.test.ts.

import { describe, expect, it } from "vitest";

import { agreeWithBash, compareWithBash, REAL_BASH } from "../helpers/shell-parity.js";

const TREE = { "lines.txt": "one\ntwo\nthree\n", "pairs.txt": "a b\nc d\n" };
// The harness admits only explicit names; Bash and kompjutr both export them.
const ENV = { i: "", a: "", l: "", x: "", y: "", n: "" };

async function compare(source: string): Promise<void> {
  agreeWithBash(await compareWithBash(source, { tree: TREE, env: ENV }));
}

describe("the while parity suite has something to compare against", () => {
  it("found GNU bash", () => {
    expect(REAL_BASH).toBe(true);
  });
});

describe.skipIf(!REAL_BASH)("while and until match Bash", () => {
  it("run the body while the condition holds", async () => {
    await compare("i=0; while [ $i -lt 3 ]; do echo $i; i=$((i+1)); done");
    await compare("i=0; until [ $i -ge 3 ]; do echo $i; i=$((i+1)); done");
    await compare("while false; do echo never; done; echo st=$?");
    await compare("until true; do echo never; done; echo st=$?");
    await compare("i=0\nwhile\n  [ $i -lt 2 ]\ndo\n  echo $i\n  i=$((i+1))\ndone");
    await compare("i=0; while i=$((i+1)); [ $i -le 2 ]; do echo $i; done");
  });

  it("return the last body status, or 0 when the body never ran", async () => {
    await compare("i=0; while [ $i -lt 2 ]; do i=$((i+1)); false; done; echo st=$?");
    await compare("false; while false; do :; done; echo st=$?");
    await compare("i=0; until [ $i = 1 ]; do i=1; (exit 4); done; echo st=$?");
  });

  it("honour break and continue, with levels", async () => {
    await compare("i=0; while :; do i=$((i+1)); [ $i = 3 ] && break; echo $i; done");
    await compare("i=0; while [ $i -lt 4 ]; do i=$((i+1)); [ $i = 2 ] && continue; echo $i; done");
    await compare(
      "for a in 1 2; do i=0; while :; do i=$((i+1)); [ $i = 2 ] && continue 2; echo $a$i; done; done",
    );
    await compare("while :; do while :; do break 2; done; echo no; done; echo out");
    await compare(
      "i=0; while i=$((i+1)); [ $i -lt 5 ] || break; [ $i != 2 ] || continue; do echo $i; done",
    );
    await compare("while break; do echo no; done; echo st=$?");
  });

  it("take redirections and pipelines", async () => {
    await compare('while read -r l; do echo "<$l>"; done < lines.txt');
    await compare('while read -r x y; do echo "$y-$x"; done < pairs.txt');
    await compare("printf '1\\n2\\n' | while read -r l; do echo $l; done; echo after");
    await compare("i=0; while [ $i -lt 2 ]; do echo $i; i=$((i+1)); done | tr 0-9 a-j");
    await compare("i=0; while [ $i -lt 2 ]; do echo $i; i=$((i+1)); done > out.txt; cat out.txt");
    await compare("n=0; cat lines.txt | while read -r l; do n=$((n+1)); done; echo $n");
    await compare("while read -r l; do echo $l; break; done < lines.txt; echo next");
  });

  it("follow set -e as Bash does", async () => {
    await compare("set -e; while false; do :; done; echo after");
    await compare("set -e; i=0; while [ $i -lt 1 ]; do i=1; false; echo no; done; echo after");
    await compare("set -e; until false; do break; done; echo after");
  });

  it("expand inside a substitution", async () => {
    await compare('echo "$(i=0; while [ $i -lt 3 ]; do printf %s $i; i=$((i+1)); done)"');
    await compare('x=$(while read -r l; do echo $l; done < lines.txt); echo "$x"');
  });

  it("treat their reserved words as ordinary words elsewhere", async () => {
    await compare("echo while until do done");
  });
});
