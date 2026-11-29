// `${NAME#…}`, `${NAME/…}`, `${NAME:offset:length}`, `${NAME^…}`, and `$'…'`
// are compared with Bash under the controlled environment in shell-parity.ts.

import { describe, it } from "vitest";

import { agreeWithBash, compareWithBash, REAL_BASH } from "../helpers/shell-parity.js";

const ENV = {
  x: "abcabc",
  e: "",
  f: "dir/file.tar.gz",
  p: "*b",
  v: "<&>",
  w: "\\&",
  y: "hello World",
  u: "",
  z: "a/b c/d",
};

async function compare(source: string, env: Readonly<Record<string, string>> = ENV): Promise<void> {
  agreeWithBash(await compareWithBash(source, { env, tree: { "a1.txt": "", "b.txt": "" } }));
}

describe.skipIf(!REAL_BASH)("pattern removal matches Bash", () => {
  it("removes the shortest or longest prefix or suffix", async () => {
    await compare(
      `echo "\${x#a}" "\${x##*b}" \${x%c*} "\${x%%b*}" "\${x#*}" "\${x##*}" "\${x%*}" "\${x%%*}"`,
    );
    await compare(`echo \${f##*/} \${f%/*} \${f%%.*} \${f#*.} \${f%.*} "[\${e#*}]"`);
  });

  it("matches unquoted expansions as patterns and quoted text literally", async () => {
    await compare(`echo "\${x#$p}" "\${x#"$p"}" "\${x#\\a}" "\${x#"*"}" "\${x#'a'}"`);
  });
});

describe.skipIf(!REAL_BASH)("pattern replacement matches Bash", () => {
  it("replaces the first, every, a prefix, or a suffix match", async () => {
    await compare(
      `echo "\${x/b/Q}" "\${x//b/Q}" "\${x/#a/Z}" "\${x/%c/Z}" "\${x/b}" "\${x//[ab]/-}"`,
    );
    await compare(`echo "\${x/a*c/}" "\${x//b*/X}" "\${x//*/X}" "\${x/b/x/y}"`);
  });

  it("handles empty patterns and empty values as Bash does", async () => {
    await compare(`echo "[\${x/#/X}] [\${x/%/X}] [\${x//}] [\${x/}] [\${x///X}] [\${x//\\*/X}]"`);
    await compare(`echo "[\${e/*/X}] [\${e/#/X}] [\${e//*/X}] [\${e/%/X}] [\${u/a/b}]"`);
  });

  it("reads a slash after the operator as part of the pattern", async () => {
    await compare(`echo \${z//\\//_} "\${z// /_}" "\${z/c\\/d/X}" \${z////:} \${z/#//X}`);
  });

  it("substitutes the match for an unquoted ampersand", async () => {
    await compare(`echo "\${x//b/[&]}" "\${x//b/\\&}" "\${x//b/"&"}" "\${x/b/'&'}" \${x//b/&&}`);
    await compare(`echo "\${x/b/$v}" \${x/b/$v} "\${x/b/"$v"}" "\${x/b/$w}"`);
  });

  it("expands a tilde and keeps glob characters in the replacement literal", async () => {
    await compare(`echo "\${x/b/~}" "\${x/b/*}" "\${x/b/ }" "\${x/b/\\}}"`, {
      ...ENV,
      HOME: "/home/a",
    });
  });
});

describe.skipIf(!REAL_BASH)("bracket classes in patterns match Bash", () => {
  it("reads POSIX character classes", async () => {
    await compare(`s="a b	c"; echo \${s//[[:space:]]/_}; d=abc1; echo \${d//[[:digit:]]/_}`, {
      ...ENV,
      s: "",
      d: "",
    });
  });

  it("forms a class after expanding and unquoting what is inside it", async () => {
    await compare(`y=b; echo \${x//[$y]/} "\${x//["b"]/-}" \${z//[ ]/_} \${x/[]]/Q}`, {
      ...ENV,
      y: "",
    });
    await compare("y=b; echo [$y].txt [!$y]1.txt [$y [a$y]*", { ...ENV, y: "" });
    await compare("echo [$(echo a)]1.txt [\\a]1.txt");
  });

  it("ends a class at an unquoted closing character only", async () => {
    await compare(`s="a}b"; echo \${s//[\\}]/_} "\${s//["}"]/-}"; echo \${z//[\\/]/_}`, {
      ...ENV,
      s: "",
    });
  });

  it("splits a default word at a blank inside a class", async () => {
    await compare(`echo \${e:-[a b].txt} "\${e:-[a b].txt}"`);
  });

  it("reads one-character equivalence classes and collating symbols", async () => {
    await compare("echo [[=a=]]1.txt [[.b.]].txt; case c in [[=a=]]) echo bad;; *) echo no;; esac");
  });
});

describe.skipIf(!REAL_BASH)("substrings match Bash", () => {
  it("counts offsets and lengths from either end", async () => {
    await compare(`echo "\${x:1}" "\${x:1:2}" "\${x: -2}" "\${x:1:-1}" "\${x:(-3):2}" "\${x::2}"`);
    await compare(
      `echo "[\${x: -9}] [\${x:9}] [\${x:6}] [\${x:2:-4}] [\${x: -2:1}] [\${x:1:0}] [\${x:0:99}]"`,
    );
  });

  it("evaluates offsets as arithmetic", async () => {
    await compare(`echo "\${x:1:$((1+1))}" "\${x:\${#x}-2}" \${x:1?1:2} \${x:(1?2:3)} \${x:p2}`, {
      ...ENV,
      p2: "1",
    });
  });

  it("fails a negative end before the offset and a bad expression", async () => {
    await compare(`echo "\${x:3:-4}"; echo after`);
    await compare(`echo \${x:1:2:3}; echo after`);
  });

  it("fails an unset name under set -u", async () => {
    await compare(`set -u; echo "\${x:zz}"; echo after`);
  });
});

describe.skipIf(!REAL_BASH)("case modification matches Bash", () => {
  it("counts and converts characters under a UTF-8 locale", async () => {
    await compare(`LC_ALL=C.UTF-8; x=İßé; echo \${x,} \${x,,} \${x^^} \${#x} \${x:1:1} \${x/?é/-}`);
  });

  it("changes the first or every matching character", async () => {
    await compare(`echo "\${y^}" "\${y^^}" "\${y,}" "\${y,,}" "\${y^^o}" "\${x^b}" "\${x^^[ab]}"`);
  });
});

describe.skipIf(!REAL_BASH)("ANSI-C quoting matches Bash", () => {
  it("decodes escapes", async () => {
    await compare(
      "printf '<%s>\\n' $'a\\tb' $'\\x41\\101\\u0041' $'it\\'s' $'a\\0b' $'\\c?\\cA' \"$'x'\" | tr '\\t\\001\\177' T1D",
    );
    await compare(`echo "\${u:-$'a\\tb'}" "\${x/b/$'\\t'}" | tr '\\t' T`);
    await compare("echo $'\\c' $'a\\c'b");
  });
});
