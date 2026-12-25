// `..` after a symlink, against the host tools through Bash. The kernel walks
// a path component by component, so `sub/..` is the parent of the directory
// `sub` links to. Reading it as text names another file, which a command then
// reads, overwrites, or deletes without an error. The seed holds regular files
// only, so each script makes its own links.

import { describe, expect, it } from "vitest";

import {
  agreeWithBash,
  compareWithBash,
  REAL_BASH,
  type ShellTree,
} from "../helpers/shell-parity.js";

const TREE: ShellTree = {
  f: "one\n",
  g: "gee\n",
  "d/f": "two\n",
  "d/only": "only in d\n",
  "d/s/x": "ex\n",
  "e/keep": "keep\n",
};

const LINKS = [
  "ln -s d/s sub",
  'ln -s "$(pwd)/d/s" abs',
  "ln -s sub chain",
  "ln -s ../d/s e/rel",
  "ln -s d ld",
  "ln -s only d/l",
  "ln -s g l",
  "ln -s nope dangling",
  "ln -s loop2 loop1",
  "ln -s loop1 loop2",
].join("; ");

/** Every file that a wrong `..` could have read, changed, or removed. */
const STATE = [
  "echo status $?",
  "for name in f g l d/f d/only d/l d/s/x d/new d/s/new new e/new; do",
  'if [ -f $name ]; then echo "== $name"; cat $name; fi; done',
  "readlink l d/l",
  "ls . d d/s e",
].join("\n");

async function agrees(source: string): Promise<void> {
  agreeWithBash(
    await compareWithBash(`${LINKS}; ${source}`, { tree: TREE, env: { name: "", W: "", p: "" } }),
  );
}

/** The command's own diagnostics may be worded differently; what it did may not differ. */
async function does(source: string): Promise<void> {
  await agrees(`{ ${source}; } 2>/dev/null\n${STATE}`);
}

/** Relative, absolute, a chain of links, and a link inside another directory. */
const PARENTS = ["sub/..", "abs/..", "chain/..", "e/rel/..", "sub/../s/..", "sub/./..//"] as const;

describe("the `..` parity suite has something to compare against", () => {
  it("found GNU bash", () => {
    expect(REAL_BASH).toBe(true);
  });
});

describe.skipIf(!REAL_BASH)("`..` after a link to a directory is the target's parent", () => {
  it.each(
    PARENTS.flatMap((parent) => [
      `cat ${parent}/f`,
      `cat < ${parent}/f`,
      `cat ${parent}/f | head -1; head -1 ${parent}/f; tail -1 ${parent}/f; wc -c ${parent}/f`,
      `grep -n o ${parent}/f; sed -n 1p ${parent}/f; awk 1 ${parent}/f; sort ${parent}/f`,
      `[ -e ${parent}/only ]; echo $?; [ -f ${parent}/g ]; echo $?; [ -L ${parent}/l ]; echo $?`,
      `ls ${parent}; ls ${parent}/s; ls -d ${parent}`,
      `echo ${parent}/*; cat ${parent}/on*`,
    ]),
  )("%s", async (source) => {
    await agrees(source);
  });

  it.each(
    PARENTS.flatMap((parent) => [
      `echo new > ${parent}/f`,
      `echo new >> ${parent}/f`,
      `echo new > ${parent}/new`,
      `echo new 2> ${parent}/new; cat nope 2>> ${parent}/new`,
      `rm ${parent}/f`,
      `rm -r ${parent}/s`,
      `rm -f ${parent}/g`,
      `mv ${parent}/f moved; cat moved`,
      `mv g ${parent}/f`,
      `mv g ${parent}`,
      `cp ${parent}/f new`,
      `cp g ${parent}/new`,
      `cp g ${parent}`,
      `cp -r ${parent}/s new; cat new/x`,
      `mkdir ${parent}/made`,
      `mkdir -p ${parent}/made/deep`,
      `touch ${parent}/made`,
      `sed -i s/o/0/ ${parent}/f`,
      `sed -i s/o/0/ ${parent}/l`,
      `rmdir ${parent}/s`,
      `echo t | tee ${parent}/new`,
    ]),
  )("%s", async (source) => {
    await does(source);
  });

  it.each([
    "cat sub/../../f",
    "cat ld/s/../f",
    "cat ld/../f",
    "cat sub/../s/../f",
    "cat sub/../../sub/../only",
    "diff sub/../f f",
    "cmp sub/../f d/f; echo $?",
    "find sub/.. | sort; find sub/../s",
    "find d/s sub/../f -delete; echo $?; ls d",
    "find d/s ../nope d/s/../f -delete; echo $?; ls d",
    "grep -r two sub/..",
    "rg two sub/..",
    "du -s sub/../s | cut -f2",
    "printf 'sub/../f\\nsub/../only\\n' | xargs cat",
    "printf 'sub/../f\\n' | xargs rm; cat f; cat d/f; echo $?",
    "while read line; do echo got $?; done < sub/../f",
    "readlink sub/../l; realpath --relative-to=. sub/../f",
  ])("%s", async (source) => {
    await agrees(source);
  });

  it.each([
    "cat sub/../f > d/f",
    "cat d/f >> sub/../f",
    "echo a > sub/../f; echo b >> d/f",
    "mv sub/../f sub/../s/x",
    "cp sub/../f sub/../s/x d/f e",
    "rm sub/../f sub/../only",
    "rm sub sub/../f",
    "rm -r d/s sub/../f",
    "mv sub sub/../f e",
    "cp -r sub/.. new; ls new",
    "cp -r d/. new; ls new",
    "rm sub; echo new > ld/s/../f",
    // Bash empties the output before the command reads it, by whatever name.
    "cd sub; sort ../s/x > x",
    "cd sub; sort x > ../s/x",
    "cd sub; sort < ../s/x > x",
    "cd sub; sort < x > ../s/x",
    "sort sub/../f f > f",
  ])("%s", async (source) => {
    await does(source);
  });
});

// Each of these commands moves the way to one of its own later operands.
describe.skipIf(!REAL_BASH)("an operand is resolved when its turn comes", () => {
  const OUT = "mkdir a out; echo outer > out/f; cp g a/sub; ln -s ../d/s out/sub";
  it.each([
    `${OUT}; mv a/sub out/sub/../f out; ls a out; cat out/f`,
    "mkdir a a/../b; ls -d a b",
    "mkdir e/n e/n/../m",
    "mkdir n n/s n/s/../t; ls n",
    "cp -r d e/d/../../g e; ls e e/d",
    "ln -s d/s new > new/../f",
    "ln -s d/s new 2> new/../f",
    "mkdir -p new/s > new/s/../f",
  ])("%s", async (source) => {
    await does(source);
  });

  // What cannot be done is reported, and the operands after it still have their turn.
  it.each([
    "mkdir a a/../b a/../a c; ls -d a b c",
    "mkdir nope/../made after; ls -d after",
    "mkdir loop1/../made after; ls -d after",
    "mkdir -p f/../made after; ls -d after",
    "touch nope/../made after; ls after",
    "cp loop1/../f g e",
    "rm sub sub/../f g",
  ])("%s", async (source) => {
    await does(source);
  });

  // The operands after one that cannot be taken have their turn as well.
  it.each([
    "rm g d/f missing",
    "rm g d/f sub/../missing",
    "rm g d/f e",
    "rm f/../g g d/f",
    "rm loop1/../f g d/f",
    "rm -f loop1/../f g d/f",
    "rm -r sub/.. g",
    "rm -rf d/. g",
    "mv missing g d/f e",
    "mv sub/../missing g d/f e",
    "mv loop1/../f g d/f e",
    "mv sub sub/../f g d/f e",
    "mv sub/.. g d/f e",
    "mv d/. g d/f e",
  ])("goes on after an operand it cannot take: %s", async (source) => {
    await does(source);
  });

  // The kernel follows 40 links in one path. The shell counts anew after a `..`, so only one side
  // with more than 40 is compared (docs/reference/shell.md).
  it.each([
    `ln -s . d/here; rm sub/../${"here/".repeat(39)}f`,
    `ln -s . d/here; rm d/../d/${"here/".repeat(41)}f`,
  ])("%s", async (source) => {
    await does(source);
  });

  it.each([
    "cp -r ld/s/../s/. new; ls new",
    "cp -r ld/s/../s e; ls e/s",
    "cp -r sub/../s e; ls e/s",
    "mkdir -p d/s/deep/er; cp -r ld/s/../s/deep e; ls e/deep",
    "mkdir -p d/s/deep/er; cp -r ld/s/. new; ls new/deep",
  ])("copies a tree reached through a link: %s", async (source) => {
    await does(source);
  });
});

describe.skipIf(!REAL_BASH)("an operand below a linked working directory", () => {
  it.each([
    "cd sub && cat ../f",
    "cd sub && cat ../../f",
    "cd sub && cat < ../f",
    "cd sub && echo ../*",
    "cd sub && ls ..",
    "cd sub && ls -d ../s",
    "cd sub && find .. | sort",
    "cd ld/s && cat ../f ../../f",
    "cd ld/s && ls -d ..; [ -L .. ]; echo $?; find .. | sort",
    "cd abs && cat ../f",
    "cd chain/ && cat ./../f",
    "cd sub && (cd .. && cat f); cat ../f",
    "cd sub && cat ../sub/x",
  ])("%s", async (source) => {
    await agrees(source);
  });

  it.each([
    "echo new > ../f",
    "echo new >> ../f",
    "rm ../f",
    "mv x ../f",
    "mv ../f .",
    "cp ../f new",
    "cp x ..",
    "sed -i s/o/0/ ../f ../l",
    "mkdir ../made",
    "sort ../s/x -o ../new",
  ])("cd sub; %s", async (source) => {
    await does(`(cd sub; ${source})`);
  });
});

// A process keeps its working directory, whatever a command does to the link it came through.
describe.skipIf(!REAL_BASH)("a `..` that only climbs from the working directory", () => {
  it.each([
    "cd ld; rm ../ld ../f",
    "cd ld; mv ../ld ../f ../e",
    "cd ld; rm -r ../ld ../d/s ../g",
    "cd ld; cp -r ../ld ../g ../e",
    "cd ld/s; rm ../../ld ./../f",
    "cd d; mv ../g ../sub ../e; rm ../f",
    // The link the directory was entered through is replaced before `../f` is moved.
    'W=$(pwd); mkdir a; ln -s e a/ld; echo three > e/f; cd ld/s; mv "$W/a/ld" ../f "$W"',
    "mkdir a; ln -s e a/ld; echo three > e/f; cd ld/s; mv ../../a/ld ../f ../..",
    // One text, two directories: from `/` through the new link, and from where the process is.
    'W=$(pwd); mkdir a e/s; ln -s e a/ld; echo three > e/f; cd ld/s; mv ../../a/ld ../only "$W/ld/s/../f" ../..',
    'W=$(pwd); mkdir a e/s; ln -s e a/ld; echo three > e/f; cd ld/s; mv ../../a/ld "$W/ld/s/../keep" ../f ../..',
    'W=$(pwd); mkdir e/s; echo three > e/f; cd ld/s; find "$W/ld" "$W/e/s/../f" ../f -delete',
    'W=$(pwd); mkdir e/s; echo three > e/f; cd ld/s; rm -r "$W/ld" "$W/e/s/../f" ../f',
    'W=$(pwd); mkdir z; cd ld/s; mv "$W/ld" ../missing "$W/ld/s/../f" "$W/z"',
    'W=$(pwd); cd ld/s; rm "$W/ld" "$W/ld/s/../only" ../f "$W/ld/s/../f"',
    'W=$(pwd); mkdir a e/s; ln -s e a/ld; echo three > e/f; cd ld/s; mv "$W/a/ld" "$W/ld/s/../keep" ../f "$W"',
    'W=$(pwd); cd ld/s; find "$W/ld" ../s/../only -delete',
    'W=$(pwd); cd ld/s; find "$W/ld" t/../x -delete',
    'W=$(pwd); mkdir new d/t; cd d/t; rmdir "$W/d/t" ../../new',
    "mkdir d/s/t; cd ld/s; rm ../../ld t/../x ../s/../f ../s/../only",
    'W=$(pwd); cd sub; find "$W/sub" "$W/d/s/../only" ../f -delete',
  ])("is not moved by the command: %s", async (source) => {
    await does(`(${source})`);
  });
});

// It holds for one command; what it starts and what runs beside it look for themselves.
describe.skipIf(!REAL_BASH)("a command that removes the way to its own directory", () => {
  const MOVED =
    "W=$(pwd); mkdir -p a e/s/t d/s/t; ln -s e a/ld; echo three > e/f; echo wrong > e/s/x";
  it.each([
    'W=$(pwd); cd sub; find "$W/sub" ../f -exec true \\; -delete',
    `${MOVED}; cd ld/s; find ../../a/ld ../t/../f -exec mv {} "$W" \\;`,
    'W=$(pwd); mkdir d/s/t; cd ld/s; find "$W/ld" t/../x -print -delete | while read p; do echo "$p" > /dev/null; done',
    `${MOVED}; cd ld/s; mv "$W/a/ld" ../f "$W" | cat; cat "$W/f"`,
    `${MOVED}; cd ld/s; rm ../../ld t/../x ../../e/f ../f`,
    `${MOVED}; cd ld/s; mv "$W/ld" t/../x ../s/../f "$W/a"`,
    // The later operand leads through what the command has just taken away.
    "cd sub; rm ../../sub ../../sub/../f",
    "cd sub; rm ../../sub ../../d/../f",
    'W=$(pwd); cd sub; rm "$W/sub" "$W/sub/../f"',
    'W=$(pwd); cd sub; mv ../../sub ../../sub/../f "$W/e"',
    "cd sub; find ../../sub ../../sub/../f -delete",
    "mkdir d/s/t; cd sub; rm -r t ../../sub t/../x",
    'W=$(pwd); mkdir d/s/t; cd sub; mv t "$W/sub" t/../x "$W/e"',
    // The working directory itself goes, and the next `..` would leave through it.
    "cd sub; rm -r ../s ../s/../f",
    "cd sub; rm -r ../../d/s ../s/../only ../f",
    'W=$(pwd); cd sub; mv ../s ../s/../f "$W/e"',
    "cd sub; find ../s ../s/../f -delete",
    'W=$(pwd); cd sub; find "$W/d/s" ../s/../f -maxdepth 0 -exec rm -r {} \\;',
    "mkdir d/t d/n n; ln -s d/t lt; cd lt; rmdir ../t ../n",
    "mkdir d/t d/n n; ln -s d/t lt; cd lt; rmdir ../t ../t/../n ../../n",
    "mkdir -p d/n/t n d/t; ln -s d/n/t lt; cd lt; rmdir -p ../t/ ../../t",
    // An operand that went with an earlier one does not stop the others.
    "mkdir out src n; touch out/a n/b; rm -r out src/../n out/a",
    "mkdir out src n; touch out/a n/b; rm -rf out src/../n out nope",
  ])("%s", async (source) => {
    await does(`(${source})`);
  });

  it.each(["cp -r d/. d; echo $?; cp -r d/. ld; echo $?; ls d/s"])(
    "cp refuses a copy into itself before it copies: %s",
    async (source) => {
      await does(source);
    },
  );
});

// A process keeps the directory itself: its name, and the link it came through, may go.
describe.skipIf(!REAL_BASH)("a working directory whose way in is gone", () => {
  const MOVED =
    "W=$(pwd); mkdir -p a e/s/t d/s/t; ln -s e a/ld; echo three > e/f; echo wrong > e/s/x";
  it.each([
    "W=$(pwd); mkdir e/s; echo wrong > e/s/x; cd sub; rm $W/sub; ln -s e/s $W/sub; rm x",
    "cd sub; rm ../../sub; cat ../f ../d/f",
    "cd sub; mv ../../sub ../../new; cat ../f; echo two > ../../new/x",
    "cd sub; rm ../../sub; cat ../sub/../f; cat s/../f; cat ../d/nope/../f",
    "cd sub; rm ../../sub; rm ../f",
    "cd sub; rm ../../sub; echo hi > ../f",
    "cd sub; rm ../../sub; sed -i s/o/0/ ../f",
    "cd sub; mv ../../sub ../../other; mv ../f ../g",
    "cd sub; rm ../../sub; rm -r ../../d/s ../e",
    "cd sub; rm ../../sub; cd ..; echo new > new",
    "cd sub; rm ../../sub; cd ../..; rm f",
    'W=$(pwd); cd sub; rm "$W/sub" "$W/d/../g" x',
    'W=$(pwd); cd sub; find "$W/sub" "$W/e/keep" -exec mv {} ../s ;',
    "W=$(pwd); cd sub; printf '%s\n' \"$W/sub\" ../f ../only | xargs -n 1 rm",
    `${MOVED}; cd ld/s; mv ../../a/ld ../s/../f t/../x ../..`,
    `${MOVED}; cd ld/s; cp -r ../../a/. ../s/../f t/../x ../..`,
    `${MOVED}; cd ld/s; mv t/../x ../../a/ld t/../x ../..`,
    `${MOVED}; cd ld/s; cp -r t/../x ../../a/. t/../x ../..`,
    `${MOVED}; cd ld/s; mv ../s/../f ../../a/ld ../s/../f ../..`,
    `${MOVED}; cd ld/s; find "$W/a/ld" ../f -exec mv {} "$W" ;`,
    `${MOVED}; cd ld/s; find "$W/a/ld" ../f t/../x -exec mv {} "$W" ;`,
    `${MOVED}; cd ld/s; printf '%s\n' "$W/a/ld" ../f t/../x | xargs -I{} mv {} ../..`,
    'W=$(pwd); rm "$W/ld"; cd sub && rm -r loop1/./ ../chain; find "" -maxdepth 1 -exec rm -r {} +',
    "echo x > new > nope/../g",
    "rm f > nope/../g",
    // The directory itself moves, or a directory above it.
    "cd d/s; mv ../../d ../../new; cat ../f; echo hi > x; cd ..; echo hi > new",
    "cd d/s; mv ../../d ../../new; mkdir ../../d; cd ..; ls > made",
    "cd d/s; mv ../s ../../e/new; cat ../keep; rm ../keep; rm ../f",
    "cd d/s; mv ../s ../../e/new; (cd ..; rm keep)",
    "cd d; mv ../d ../e/new; ls * ../*; rm -r s",
    // It is removed. A new one of the same name is another directory.
    "cd d/s; rm -r ../s; mkdir ../s; echo hi > new; cat ../f; ls ../s",
    "cd d/s; rm -r ../s; echo hi > ../../new; rm ../f",
    "cd d/s; rmdir ../s; rm x; rmdir ../s; mkdir ../s; touch new; rm ../f",
    "cd d/s; rm x; find ../s -delete; mkdir ../s; echo hi > new; echo hi > ../new",
    "cd d/s; (rm -r ../s; mkdir ../s); echo hi > new; echo hi > ../new",
  ])("%s", async (source) => {
    await does(`(${source})`);
  });

  // Bash still reaches the directory above a removed one after that one was removed too.
  it.each([
    "cd d/s; rm -r ../../d; rm ../../f",
    "cd d/s; mv ../s ../../e; rm -r ../../e; rm ../f ../../f",
    "cd d; mv ../d ../e/d; rm -r ../../e; rm -r ../d ../f f",
  ])("is refused a `..` once the directory above is gone too: %s", async (source) => {
    const { ours } = await compareWithBash(`${LINKS}; (${source}) 2> /dev/null; cat f g`, {
      tree: TREE,
      env: { name: "" },
    });
    expect(new TextDecoder().decode(ours.stdout)).toBe("one\ngee\n");
  });
});

describe.skipIf(!REAL_BASH)("cd is logical and falls back to the physical directory", () => {
  it.each([
    "cd sub/.. && cat f",
    "cd sub && cd .. && cat f",
    "cd sub && cd ../d && cat f",
    // No `/…/s` beside the link, so Bash tries the path as the kernel reads it.
    "cd sub/../s && cat x && cat ../f",
    "cd sub && cd ../s && cat x && cd .. && cat f",
    "cd ld/s/.. && cat f",
    "cd d/s/../.. && cat f",
    "cd sub/.. && cd - > gone; ls",
  ])("%s", async (source) => {
    await agrees(source);
  });

  it.each([
    "cd sub/../nope",
    "cd nope/..",
    "cd nope/../d",
    "cd dangling/..",
    "cd loop1/..",
    "cd f/..",
    "cd f/../d",
    "cd d/f/../s",
  ])("%s stays where it was", async (source) => {
    await does(source);
  });
});

/** `..` leaves only a directory that is there. */
// `cat` and `ls` stop at a loop of links, whether or not a `..` follows it.
const REFUSED = ["nope/..", "f/..", "dangling/..", "loop1/..", "sub/x/..", "sub/../nope/.."];

describe.skipIf(!REAL_BASH)("`..` after anything but a directory names nothing", () => {
  it.each(
    REFUSED.flatMap((parent) => [
      `cat ${parent}/f`,
      ...(parent === "loop1/.." ? [] : [`cat f ${parent}/f g`, `ls ${parent}`, `ls ${parent}/f`]),
      `cat < ${parent}/f`,
      `head ${parent}/f`,
      `echo ${parent}/*`,
      `echo new > ${parent}/f`,
      `echo new >> ${parent}/new`,
      `rm ${parent}/f`,
      `rm -f ${parent}/f`,
      `rm -r ${parent}/d`,
      `mv g ${parent}/new`,
      `mv g ${parent}/f`,
      `mv ${parent}/f new`,
      `cp g ${parent}/new`,
      `cp ${parent}/f new`,
      `mkdir ${parent}/made`,
      `touch ${parent}/new`,
      `sed -i s/o/0/ ${parent}/f`,
      `rmdir ${parent}/e`,
      `[ -e ${parent}/f ]`,
      `echo t | tee ${parent}/new`,
    ]),
  )("%s", async (source) => {
    await does(source);
  });

  it.each([
    "mkdir -p nope/../made",
    "mkdir -p nope/deep/../made nope/../e/made",
    "mkdir -p sub/../nope/../made",
    "mkdir -p f/../made",
  ])("%s", async (source) => {
    await does(source);
  });
});

describe.skipIf(!REAL_BASH)("a directory named by its own `.` or `..` stays where it is", () => {
  it.each([
    "rm -r sub/..",
    "rm -rf sub/../",
    "rm -rf d/.",
    "rm -r ..",
    "rm -rf d/s/..",
    "rm -r .",
    "rm -r sub/.",
    "rm sub/.",
    "mv sub/.. new",
    "mv sub/../ e",
    "mv d/. e",
    "mv g d/s/.. e",
  ])("%s", async (source) => {
    await does(source);
  });

  it.each(["rm -r sub/..", "rm -rf d/.", "mv sub/.. new", "mv d/. new", "rmdir f/. e/."])(
    "says so as the host does: %s",
    async (source) => {
      await agrees(source);
    },
  );
});

describe.skipIf(!REAL_BASH)("a glob keeps the `..` before it as typed", () => {
  it.each([
    "echo sub/../* sub/../on*",
    "echo sub/../../* abs/../[fo]*",
    "echo sub/../s/* sub/../nope/*",
    "echo d/../* d/s/../[fo]*",
    "echo sub/..//* d/..//./f*",
    "echo nope/../* f/../* loop1/../* dangling/../*",
    "cat sub/../on*",
    "cd sub; echo ../* ../../d*",
  ])("%s", async (source) => {
    await agrees(source);
  });

  it.each(["rm sub/../on*", "rm sub/../f* g", "cd sub; rm ../on*"])("%s", async (source) => {
    await does(`(${source})`);
  });
});

describe.skipIf(!REAL_BASH)("find goes on after a starting point it cannot reach", () => {
  it.each([
    "find loop1/../f d -name x -delete",
    "find f loop1/ d/s -name x -delete",
    "find loop1/. sub/../only -delete",
  ])("%s", async (source) => {
    await does(source);
  });
});
