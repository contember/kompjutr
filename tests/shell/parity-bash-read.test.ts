// `read` is compared with Bash under the controlled environment in
// shell-parity.ts: field splitting, backslash handling, -r -d -n -N -p -s,
// incomplete input, and the unread rest left for the next reader. Its
// retained-memory bound is pinned in loops.test.ts.

import { describe, expect, it } from "vitest";

import { agreeWithBash, compareWithBash, REAL_BASH } from "../helpers/shell-parity.js";

const TREE = { "f.txt": "a b\nc d\n", "lines.txt": "l1\nl2\nl3\n" };
// The harness admits only explicit names; Bash and kompjutr both export them.
const ENV = { a: "", b: "", c: "", x: "", y: "", line: "", REPLY: "" };

async function compare(source: string): Promise<void> {
  agreeWithBash(await compareWithBash(source, { tree: TREE, env: ENV }));
}

describe("the read parity suite has something to compare against", () => {
  it("found GNU bash", () => {
    expect(REAL_BASH).toBe(true);
  });
});

describe.skipIf(!REAL_BASH)("read matches Bash", () => {
  it("splits fields as Bash does", async () => {
    await compare('read a b <<< "  one   two  three  "; echo "[$a][$b]"');
    await compare('read <<< "  sp  "; echo "[$REPLY]"');
    await compare('IFS=: read a b <<< "x:y:"; echo "[$a][$b]"');
    await compare('IFS=": " read a b c <<< " x : y  z: "; echo "[$a][$b][$c]"');
    await compare('IFS= read -r a <<< "  lead  "; echo "[$a]"');
    await compare('IFS=, read a b <<< "1,2,3,"; echo "[$a][$b]"');
    await compare('IFS=, read a b <<< "1,,"; echo "[$a][$b]"');
    await compare(`read a b c <<< "x"; echo "[$a][\${b-u}][\${c-u}]"`);
  });

  it("handles backslashes with and without -r", async () => {
    await compare('read -r a <<< "a\\b"; echo "[$a]"; read a <<< "a\\b c"; echo "[$a]"');
    await compare('read a b <<< "x\\ y z"; echo "[$a][$b]"');
    await compare('printf "a\\\\\\nb c\\n" | { read x y; echo "[$x][$y]"; }');
  });

  it("reads by delimiter and by count", async () => {
    await compare(
      "printf a | { read -n 1 x; echo $? $x; }; printf abc | { read -N 3 x; echo $? $x; }",
    );
    await compare(
      'printf ab | { read -n 3 x; echo $? $x; }; printf abcdef | { read -n 2 x; cat; echo " $x"; }',
    );
    await compare('read -n 2 a <<< "abcd"; echo "[$a]"');
    await compare('read -N 3 a b <<< "a b"; echo "[$a][$b]"');
    await compare('read -d , a <<< "x,y"; echo "[$a] $?"');
    await compare('read -d "" a <<< "x y"; echo "[$a] $?"');
    await compare('read -n 0 a <<< "x"; echo "[$a] $?"');
    await compare('read -p "prompt> " -s a <<< "x"; echo "[$a]"');
  });

  it("reports incomplete input and bad operands", async () => {
    await compare('printf "x" | { read a; echo "[$a] $?"; }');
    await compare('read a < /dev/null; echo "[$a] $?"');
    await compare('read -n x a <<< "q"; echo $?');
    await compare("read 1a <<< q; echo $?");
    await compare("read -z; echo $?");
    await compare('printf "a\\0b\\n" | { read a; echo "[$a]"; }');
  });

  it.each([
    "read a < dir; echo $?",
    "while read a; do echo line; done < dir; echo $?",
    "{ read a; echo $?; } < dir",
    "read a < dir || echo failed",
  ])("reports a directory it cannot read: %j", async (source) => {
    await compare(`mkdir dir; ${source}; echo after`);
  });

  it("leaves the unread rest for the next reader", async () => {
    await compare('printf "1\\n2\\n3\\n" | { read a; cat; }');
    await compare('printf "l1\\nl2\\n" | { read a; read b; echo "$b$a"; }');
    await compare("{ read a; read b; cat; echo $b$a; } < lines.txt");
    await compare('while read x y; do echo "$y-$x"; done < f.txt');
    await compare('while read -r line; do echo "[$line]"; done <<EOF\none\n  two\nEOF');
    await compare('{ read -n 1 a; cat; } < lines.txt; echo "[$a]"');
  });
});
