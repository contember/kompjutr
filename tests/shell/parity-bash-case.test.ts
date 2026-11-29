// `case` is compared with Bash under the controlled environment in
// shell-parity.ts: matching, terminators, status, and control flow.

import { describe, it } from "vitest";

import { agreeWithBash, compareWithBash, REAL_BASH } from "../helpers/shell-parity.js";

const ENV = { x: "foo", p: "*", i: "", HOME: "/home/a" };

async function compare(source: string): Promise<void> {
  agreeWithBash(await compareWithBash(source, { env: ENV, tree: { "a.txt": "" } }));
}

describe.skipIf(!REAL_BASH)("case matches Bash", () => {
  it("runs the first matching item", async () => {
    await compare("case abc in a*) echo A;; b*) echo B;; esac");
    await compare("case abc in x|*c) echo XC;; *) echo other;; esac");
    await compare("case a in a) echo 1 ;; a) echo 2 ;; esac");
    await compare("case $x in (foo) echo paren;; esac");
    await compare("case abc in\n  a*)\n    echo multi\n    ;;\n  *) echo nope\nesac");
    await compare("case x in x) echo a; esac; echo after");
  });

  it("matches patterns as Bash does", async () => {
    await compare('case "a b" in "a b") echo quoted;; esac');
    await compare(
      'case abc in $p) echo glob;; esac; case abc in "$p") echo lit;; *) echo no;; esac',
    );
    await compare("case '*' in '*') echo star;; esac; case a in \\*) echo esc;; *) echo no;; esac");
    await compare("case x in [xyz]) echo class;; esac; case b in [!a]) echo neg;; esac");
    await compare("case /a/b in */b) echo slash;; esac; case .x in *x) echo dot;; esac");
    await compare("case ab in a?) echo q;; esac; case é in ?) echo one;; ??) echo two;; esac");
    await compare("case ~ in ~) echo tilde;; esac; case a.txt in *.txt) echo noglob;; esac");
    await compare(
      'case " a" in [[:space:]]*) echo sp;; esac; case a1 in ?[[:digit:]]) echo d;; esac',
    );
    await compare('x=a; case a in [$x]) echo m;; esac; case - in ["-"]) echo q;; esac');
    await compare("case $(echo hi) in hi) echo sub;; esac; case 2 in $((1+1))) echo arith;; esac");
  });

  it("falls through with ;& and keeps testing with ;;&", async () => {
    await compare("case a in a) echo 1;& b) echo 2;& c) echo 3;; d) echo 4;; esac");
    await compare("case a in a) echo 1;;& b) echo 2;;& *) echo 3;; esac");
  });

  it("returns the body's status, or 0 with no match or an empty body", async () => {
    await compare("false; case x in y) echo no;; esac; echo st=$?");
    await compare("false; case x in x) ;; esac; echo st=$?");
    await compare("case x in x) false;; esac; echo st=$?");
    await compare("case x in esac; echo empty=$?");
  });

  it("takes part in pipelines, redirections, set -e, and loops", async () => {
    await compare("case x in x) echo $((1+1)) ;; esac | cat");
    await compare("case x in x) echo y;; esac > out.txt; cat out.txt");
    await compare("set -e; case x in x) false;; esac; echo after");
    await compare("for i in 1 2 3; do case $i in 2) continue;; 3) break;; esac; echo $i; done");
  });

  it("closes a pattern, not the substitution, inside `$( … )`", async () => {
    await compare("echo $(case x in x) echo y;; esac) $(case x in esac)after");
    await compare("echo $(for i in case; do echo $i; done)");
    await compare(`echo $( ( case b in b) echo q;; esac ) ) "$( (case b in (b) echo r;; esac) )"`);
  });

  it("ends a pattern class at an unquoted parenthesis or blank only", async () => {
    await compare(
      'case "a)b" in a[\\)]b) echo paren;; esac; case "a b" in a[\\ ]b) echo blank;; esac',
    );
  });

  it("treats its reserved words as ordinary words elsewhere", async () => {
    await compare("echo case esac in");
    await compare("echo $(echo hi > case; cat case) $(echo ho >esac; cat esac)");
  });
});
