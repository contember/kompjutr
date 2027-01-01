// A `]` placed first in a bracket expression is a member of it, for grep and sed alike.

import { describe, it } from "vitest";
import { agreeWithBash, compareWithBash, REAL_BASH } from "../helpers/shell-parity.js";

const TREE = { "f.txt": "a]b[c\n\\]$.*\\\\n/\n^x-y\n[]\n]\nplain 1\n" };

describe.skipIf(!REAL_BASH)("a class that starts with ]", () => {
  it.each([
    "[]a]",
    "[^]a]",
    "[]]",
    "[^]]",
    "[][]",
    "[^][]",
    "[]^-]",
    "[]-_]",
    "[][:digit:]]",
    "[^][:alpha:]]",
    "x[]-]y*",
    "[a]]",
    "[a[]b",
    "^[]a].",
    "[[:alpha:]][]]",
    "\\[[^]]*\\]",
    "[]$*.^[]",
    "[]\\$*.^[]",
    "[]\\]",
    "[^]\\]",
    "[]\\\\a]",
    "[]\\-_]",
  ])("%s", async (pattern) => {
    for (const source of [
      `grep -n '${pattern}' f.txt`,
      `grep -En '${pattern}' f.txt`,
      `grep -Eo '(${pattern})' f.txt`,
      `grep -c '${pattern}' f.txt`,
      `cat f.txt | grep -ivx '${pattern}'`,
      `sed 's/${pattern}/X/' f.txt`,
      `sed -E 's/(${pattern})/<\\1>/g' f.txt`,
      `sed -n '/${pattern}/p' f.txt`,
    ]) {
      agreeWithBash(await compareWithBash(source, { tree: TREE }));
    }
  });

  it.each([
    "sed 's/[]\\/$*.^[]/\\\\&/g' f.txt",
    "sed 's|[]\\/$*.^[]|\\\\&|g' f.txt",
    "sed -E 's/[]\\/$*.^[]/\\\\&/g' f.txt",
    "sed 's/[^][:alpha:]\\/$]/X/g' f.txt",
  ])("quotes special characters: %s", async (source) => {
    agreeWithBash(await compareWithBash(source, { tree: TREE }));
  });
});
