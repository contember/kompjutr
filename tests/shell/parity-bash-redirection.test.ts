// Byte-exact Bash parity for ordered descriptor binding. File probes use `cat`
// in the same isolated run, so existence, truncation, and content are compared.

import { describe, expect, it } from "vitest";

import { agreeWithBash, compareWithBash, REAL_BASH } from "../helpers/shell-parity.js";

describe("the redirection parity suite has something to compare against", () => {
  it("found GNU bash", () => {
    expect(REAL_BASH).toBe(true);
  });
});

describe.skipIf(!REAL_BASH)("ordered descriptor bindings match Bash", () => {
  async function compare(
    source: string,
    tree: Readonly<Record<string, string>> = {},
  ): Promise<void> {
    agreeWithBash(await compareWithBash(source, { tree }));
  }

  it("routes stdout to the diagnostic sink", async () => {
    await compare("echo out 1>&2");
  });

  it("does not send diagnostic-routed stdout into a pipeline", async () => {
    await compare("echo out 1>&2 | cat");
  });

  it.each(["1>&2 2>/dev/null", "2>/dev/null 1>&2", "2>&1 1>&2", "1>&2 2>&1"])(
    "resolves left to right: %s",
    async (redirections) => {
      await compare(`echo out ${redirections}; rm missing ${redirections}`);
    },
  );

  it("creates an overwritten stdout target", async () => {
    await compare("echo out >created 1>&2; cat created");
  });

  it("truncates an overwritten stdout target", async () => {
    await compare("echo out >file 1>&2; cat file", { file: "stale bytes\n" });
  });

  it("writes bytes when the file binding is last", async () => {
    await compare("echo out 1>&2 >file; cat file", { file: "stale bytes\n" });
  });

  it.each([
    "rm missing 2> err; cat err",
    "rm missing 2>> log; rm other 2>> log; cat log",
    "echo out 2> err; cat err | wc -c",
    "printf 'out\\n'; rm missing 2> err > out; cat out err",
    "rm missing > both 2>&1; cat both",
    "rm missing 2> both 1>&2; cat both",
    "rm missing 2>&1 > out | wc -l; cat out",
    "rm missing 2> err | wc -l; cat err",
    "rm missing 2> err 2> second; cat err; echo --; cat second",
    "rm missing 2> sub/err || echo failed; cat sub/err",
  ])("writes stderr to a file: %j", async (source) => {
    await compare(source, { err: "stale bytes\n", "sub/keep": "" });
  });

  it.each([
    "echo x < nofile",
    "echo x < nofile; echo $?",
    "cat < nofile",
    "echo x < file/sub",
    "echo x < nofile > out; cat out",
    "echo x > out < nofile; cat out",
    "echo x < nofile 2>/dev/null || echo failed",
    "{ echo inner; } < nofile; echo $?",
    "echo x < file",
    "cat < file",
    "cat < nofile < file",
    "cat < file < nofile",
    "echo out > a 2> b; cat a b",
    "read a < nofile; echo $?",
    "{ echo much longer content > file; cat; } < file",
    "{ echo more >> file; cat; } < file",
    "f() { echo more >> file; cat; }; f < file",
    "while read; do echo line; done < file",
    "cat > out < file; cat out",
    "echo x >> out < nofile; cat out",
  ])("opens an input file before the command runs: %j", async (source) => {
    await compare(source, { file: "content\n" });
  });

  it.each([
    "cat < file > file; cat file",
    "cat > file < file; cat file",
    "cat < ./file > file; cat file",
    "wc -c < file > file; cat file",
    "tr a-z A-Z < file > file; cat file",
    "{ cat; } < file > file; cat file",
    "cat file > file; echo $?; cat file",
    "ln -s file link; cat < link > file; cat file",
    "sed s/c/x/ file > file; cat file",
    "sed s/c/x/ ./file > file; cat file",
    "wc -c file > file; cat file",
    "{ sed s/c/x/ file; } > file; cat file",
    "for n in 1; do sed s/c/x/ file; done > file; cat file",
    "f() { sed s/c/x/ file; }; f > file; cat file",
    "sed s/c/x/ file > other; cat other file",
  ])("truncates an output file before the command reads it: %j", async (source) => {
    await compare(source, { file: "content\n" });
  });

  it.each([
    "cat < file >> file; echo $?; cat file",
    "cat file >> file; echo $?; cat file",
    "cat - < file >> file; echo $?; cat file",
    "cat -n < file >> file; echo $?; cat file",
    "cat -n file >> file; echo $?; cat file",
    "echo x > other; cat other file other >> file; echo $?; cat file",
    "cat < ./file >> file; echo $?; cat file",
    "ln -s file link; cat < link >> file; echo $?; cat file",
    "ln -s file link; cat < file >> link; echo $?; cat file",
    "printf '%2000001s' x > big; ln -s big link; cat < big >> link; echo $?; wc -c < big",
    "env cat < file >> file; echo $?; cat file",
    "timeout 5 cat < file >> file; echo $?; cat file",
    "cat nofile file >> file 2>err; cat err file",
    ": > empty; cat empty >> empty; echo $?; cat empty",
    "cat file >> other; echo $?; cat other",
    "printf '%2000001s' x > big; cat < big >> big; echo $?; wc -c < big",
  ])("cat refuses to append a file to itself: %j", async (source) => {
    await compare(source, { file: "content\n" });
  });

  it.each([
    "echo x 2>/dev/null > nodir/out || echo failed",
    "echo x 2>/dev/null < nofile || echo failed",
    "echo x 2>err > nodir/out; cat err",
    "echo x 2>err < nofile; cat err",
    "echo x > nodir/out 2>err; cat err",
    "echo x 2>&1 < nofile",
    "echo x 2>&1 > nodir/out | wc -c",
    "cat > out 2>&1 < nofile; cat out",
    "{ echo x > nodir/out; } 2>err; cat err",
  ])("reports a failed target on the stderr bound before it: %j", async (source) => {
    await compare(source, { file: "content\n" });
  });

  it.each([
    "echo x > nodir/out | cat; echo $?",
    "echo x < nofile | cat; echo $?",
    "{ echo in; } > nodir/out | cat; echo $?",
    "echo x 2>err > nodir/out | cat; echo $?; cat err",
    "set -o pipefail; echo x < nofile | cat; echo $?",
  ])("fails only the stage whose redirection failed: %j", async (source) => {
    await compare(source, { file: "content\n" });
  });

  it.each([
    "{ cat; echo more >> file; cat; } < file",
    "{ read; echo more >> file; cat; } < file",
    "f() { cat; echo more >> file; cat; }; f < file",
    "{ cat; : > file; echo x >> file; cat; } < file",
    "{ cat; rm file; cat; } < file",
    "{ cat; cat; } < file",
  ])("reads a compound's input file to its current end: %j", async (source) => {
    await compare(source, { file: "content\nline2\n" });
  });

  const REFUSED = ["> nodir/out", ">> nodir/out", "> dir", "> file/out", "> dangling", "> loop"];
  it.each(
    REFUSED.flatMap((target) => [
      `rm file ${target}; echo $?`,
      `mv file other ${target} || echo failed`,
      `find dir -delete ${target}; echo $?`,
      `cat nofile ${target}; echo $?`,
    ]),
  )("does not start a command whose output cannot be opened: %j", async (source) => {
    const links = "ln -s nodir/deep dangling; ln -s loop loop";
    await compare(`${links}; ${source}\nls . dir; cat file`, { file: "content\n", "dir/x": "" });
  });

  it.each([
    "cp file new > nodir/out",
    "mkdir made > nodir/out",
    "touch made > nodir/out",
    "ln -s file link > nodir/out",
    "sed -i s/c/x/ file > nodir/out",
    "sort file -o other > nodir/out",
    "echo file | xargs rm > nodir/out",
    "echo x | tee file > nodir/out",
    "env rm file > nodir/out",
    "command rm file > nodir/out",
    "cd dir > nodir/out; ls",
    'read name < file > nodir/out; echo "[$name]"',
    'export name=1 > nodir/out; echo "[$name]"',
    'name=1 > nodir/out; echo "[$name]"',
    'name=$(rm file) > nodir/out; echo "[$name]"',
    "echo() { rm file; }; echo > nodir/out",
    "printf '%d\\n' x > nodir/out",
    "echo -e 'a\\tb' > nodir/out",
    "echo x > nodir/out",
    "rm file > nodir/out | cat",
    "rm file 2>/dev/null > nodir/out",
    "rm file 2> err > nodir/out; cat err",
    "rm file > nodir/out 2> err",
    "rm file > first > nodir/out",
    "rm file > nodir/out > second",
    "rm file > nodir/out < file",
    "rm file > out < nofile",
    "rm file > dir/x/",
    "rm file > fresh/",
    "rm file >> dir/",
    "rm file > nodir/out/",
    "rm file > file/out/",
    "rm file 2> dir/x/",
    "rm file > dir/x/ > out",
    "rm file > dir/x/./",
    "rm file > dir/x/.",
    "rm file > dir/.",
    "rm file > nodir/.",
    'name=1 > dir/; echo "$? [$name]"',
    'name=1 2> nodir/out; echo "$? [$name]"',
    'name=1 > nodir/out > out; echo "$? [$name]"',
    'name=1 > $EMPTY; echo "$? [$name]"',
    'name=$(rm file; echo 1) 2> nodir/out; echo "$? [$name]"',
    'name=1 name=2$name < nofile; echo "$? [$name]"',
    'name=$(rm file) > file < nofile; echo "$? [$name]"',
    'name=$(rm file) > file; echo "$? [$name]"',
    "set -e; name=$(mkdir made) 2> made/log; echo ok",
    "name=out > $name; echo $?",
    "name=$(false) > $(echo out); echo $?",
    "name=$(echo out) > $(echo out; false); echo $?",
    "name=$(rm nofile) 2> err; echo $?; cat err",
    "set -e; name=$(true) < $(echo file; false); echo ok",
    "name=$(false) < file; echo $?",
    "name=$(false) <<< text; echo $?",
    "name=$(false) << end; echo $?\ntext\nend",
    "name=$(false) < file > out; echo $?",
    "name=$(false); echo $?",
    `name= < \${name:=file}; echo "[$name]"`,
    `unset made; name=1 < \${made:=file}; echo "[$made]"`,
    `unset made; name=file; name= < \${name:-\${made:=file}}; echo new > "\${made:-other}"; cat other`,
    `unset made; name=1 > \${made:=out}; echo "[$made]"`,
    `unset made; name=1 < file > \${made?}; echo "after $?"`,
    `unset made; name=1 < \${made?}; echo "after $?"`,
    `unset made; name=1 > \${made?}; echo "after $?"`,
    "$name > nodir/out; echo $?",
    "set -u; unset name; made=$name > out; echo no",
    'name=1 $EMPTY > nodir/out; echo "$? [$name]"',
    "(name=1 > nodir/out; echo $?) | cat",
    "name=$(cat file) > file; echo $name",
    "echo x > dir/x/; cat dir/x",
    "for n in 1 2; do rm file > nodir/out; done",
  ])("nor changes anything for it: %j", async (source) => {
    const { ours, bash } = await compareWithBash(`${source}\necho $?; ls . dir; cat file`, {
      tree: { file: "content\n", "dir/x": "" },
      env: { name: "", made: "", EMPTY: "" },
    });
    agreeWithBash({ ours, bash });
  });

  it.each([
    "ls > new; cat new",
    "ls dir > dir/new; cat dir/new",
    "ln -s fresh link; rm file > link; ls; cat fresh",
    "rm file > other; cat other; ls",
    "rm new > new; echo $?; ls",
    "rm file > file; echo $?; ls",
    "mv new dir > new; echo $?; ls . dir; cat dir/new",
    "true > other; cat other; false > new; echo $?; ls",
    "cat file >> other; cat other",
  ])("leaves what the command made of an opened output: %j", async (source) => {
    await compare(source, { file: "content\n", other: "old\n", "dir/x": "" });
  });

  // The output belongs to the file that was opened, whatever has its name at the end.
  it.each([
    "{ mv t log; echo x; } > log; cat log; ls",
    "{ mv t log; echo x; } >> log; cat log; ls",
    "ln -vf t log > log; cat log; cat t",
    "find t -exec mv {} log \\; -print > log; cat log; ls",
    "find . -type f -empty -exec ln -f t {} \\; -print > report; cat report; cat t",
    "{ mv log kept; echo x; } > log; cat kept; ls",
    "{ mv log kept; echo x; } >> log; cat kept; ls",
    "{ mv dir moved; echo x; } > dir/x; cat moved/x; ls",
    "{ ln log hard; rm log; echo x; } > log; cat hard; ls",
    "{ rm log; echo x; } > log; ls",
    "{ rm log; echo new > log; echo x; } >> log; cat log",
    "{ rm -r dir; mkdir dir; echo x; } > dir/x; ls dir",
    "{ mv log kept; mv t log; echo x; } > log; cat kept log",
    "{ mv t log; rm nofile; } 2> log; cat log",
    "{ mv t log; rm nofile; echo x; } > log 2>&1; cat log",
    "{ mv t log; rm nofile; echo x; } > out 2> log; cat out log",
    "swap() { mv t log; echo x; }; swap > log; cat log",
    "ln -s log link; { mv t log; echo x; } > link; cat log",
    "{ cp t log; echo x; } >> log; cat log",
    "{ cat t > log; echo x; } >> log; cat log",
    "ln log alias; cp t log > alias; cat log; cat alias",
    "ln log alias; echo t | xargs -I{} cp {} log > alias; cat log",
    "ln log alias; find t -exec cp {} log \\; > alias; cat log",
    "mkdir -p src out/src; echo A > src/a; echo B > src/b; ln log out/src/a; ln log out/src/b; { cp src/a src/b out/src; echo ok; } >> out/src/b; cat out/src/b; cat log",
  ])("writes to the file it opened: %j", async (source) => {
    await compare(source, { t: "data\n", log: "old\n", "dir/x": "dir\n" });
  });

  it.each([
    "ln log hard; cp t log; cat hard; cat log",
    "ln dir/log hard; cp -r new/dir .; cat hard",
    "chmod 755 t; cp t log; stat -c %a log",
    "chmod 600 log; cp t log; stat -c %a log",
    "chmod 755 t; cp t fresh; stat -c %a fresh",
    "cp empty log; stat -c %s log; cp t empty; cat empty",
    "ln t twin; cp t log; cat log; rm t; cat twin",
    "mkdir -p src out/src; echo A > src/a; echo B > src/b; ln log out/src/a; ln log out/src/b; cp src/a src/b out/src; cat out/src/a; cat out/src/b; cat log",
    "mkdir -p src out/src; echo A > src/a; echo B > src/b; ln src/b out/src/a; cp src/a src/b out/src; cat out/src/a; cat out/src/b; cat src/b",
  ])("cp writes into the file that is there: %j", async (source) => {
    await compare(source, {
      t: "data\n",
      log: "old log\n",
      empty: "",
      "dir/log": "old\n",
      "new/dir/log": "new\n",
    });
  });

  // What a later target's expansion does, or that it fails, shows what was opened before it.
  it.each([
    "rm file > nodir/out > $(mkdir nodir; echo out)",
    "rm file > nodir/out > $(echo ran >> log; echo out); cat log",
    "rm file > out > $(rm nofile; echo second)",
    "echo x > first > $EMPTY",
    'echo x > first > "$EMPTY"',
    "echo x > first 2> $EMPTY",
    "echo x > first < $EMPTY",
    `echo x > first > \${made?}`,
    "echo x > file < $(cat file; echo file)",
    "echo x >> file < $(cat file; echo dir/x)",
    "echo x > log < $(mv log moved; echo file); cat moved",
    "{ echo x; } > log 2> $(mv log moved; echo err); cat moved err",
    "cat < nofile > $(echo ran > log; echo out); cat log",
    "echo x > out > $(cat out; echo second); cat out second",
    'echo x > "$name" > "$other"; cat one two',
    "cat < file > $(echo more >> file; echo out); cat out",
    "wc -l < file > $(echo more >> file; echo out); cat out",
    "cat < file 2> $(echo more >> file; echo err)",
    'set -u; unset made; rm file > nodir/a > "$made"; echo "after $?"',
    'set -u; unset made; echo x > a > "$made"',
    'f() { echo x > a > "$@"; }; f p q',
  ])("opens a target before it expands the next: %j", async (source) => {
    const { ours, bash } = await compareWithBash(`${source}\necho $?; ls . dir; cat file`, {
      tree: { file: "content\n", "dir/x": "" },
      env: { made: "", EMPTY: "", name: "one", other: "two" },
    });
    agreeWithBash({ ours, bash });
  });

  it.each([
    "> out",
    "> file",
    ">> file",
    "2> out",
    "> out 2> err",
    "< file",
    "< nofile",
    "> nodir/out",
    "> dir",
    "> out; echo x >> out; cat out",
    "false; > out; echo $?",
    "< nofile || echo failed",
    "> out && echo made",
    "> $(echo out)",
    "> $EMPTY",
    "if > out; then echo made; fi",
    "for name in a b; do > $name; done",
    "f() { > out; }; f",
    "(> out)",
    "echo x | > out",
    "> out | cat",
    "<<< text",
    "cat < file/",
  ])("a line that is only a redirection: %j", async (source) => {
    agreeWithBash(
      await compareWithBash(`${source}\necho $?; ls; cat file`, {
        tree: { file: "content\n", "dir/x": "" },
        env: { EMPTY: "", name: "" },
      }),
    );
  });

  it("fails only the stage of an ambiguous target", async () => {
    agreeWithBash(await compareWithBash("echo x > $EMPTY | cat; echo $?", { env: { EMPTY: "" } }));
  });
});
