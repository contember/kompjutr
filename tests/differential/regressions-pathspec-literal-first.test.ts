// Git compares a pathspec with a path letter by letter before it reads it as a pattern,
// and a pattern with an unclosed bracket matches nothing.

import { describe, it } from "vitest";
import type { Op } from "../helpers/differential/ops.js";
import { expectAgreement } from "../helpers/differential/run.js";

const write = (path: string, text: string): Op => ({ op: "write", path, content: { text } });
const TRACKED = ["t*", "tab", "[ab]/in", "a", "c[/f", "c[x", "s*/in", "sub/in", "subx"];
const BASE: Op[] = [
  ...TRACKED.map((path) => write(path, "one\n")),
  { op: "addAll" },
  { op: "commit", message: "one" },
];
const SPECS = [
  "t*",
  "[ab]",
  "[ab]/",
  "c[",
  "c[/",
  "c[*",
  "c[?",
  "s*",
  "s*/",
  "su*/",
  "su*/.",
  "su*/x/..",
  "x/../s*/",
  "x*/..",
  "x*/../a",
  "[",
  "t\\*",
];

describe("a pathspec is a name before it is a pattern", () => {
  const edited = [...BASE, ...TRACKED.map((path) => write(path, "two\n"))];
  // One scenario for several commands: setting a repository up costs more than running them.
  it.each(SPECS)("add, reset and checkout %s", async (path) => {
    const ops: Op[] = [
      { op: "add", paths: [path] },
      { op: "addAll" },
      { op: "reset", paths: [path] },
      { op: "checkoutPaths", ref: "HEAD", paths: [path] },
    ];
    await expectAgreement({ start: "init", setup: edited, ops });
  });

  // What the first one removes is gone for the second one; what it refuses is not.
  it.each(SPECS)("rm and rm -r %s", async (path) => {
    const rm: Op = { op: "rm", paths: [path] };
    await expectAgreement({
      start: "init",
      setup: BASE,
      ops: [rm, { ...rm, recursive: true }],
    });
  });

  it("rm of a name only its directory has asks for recursive", async () => {
    const ops: Op[] = [
      write("z*/in", "one\n"),
      { op: "addAll" },
      { op: "commit", message: "one" },
      { op: "rm", paths: ["z*"] },
    ];
    await expectAgreement({ start: "init", ops });
  });
});

describe("rm where a tracked file is a directory now", () => {
  const ops: Op[] = [
    ...["z[/in", "z[/other", "d/in", "d/other"].map((path) => write(path, "one\n")),
    { op: "addAll" },
    { op: "commit", message: "one" },
    ...["z[", "d"].flatMap((path): Op[] => [
      { op: "remove", path: `${path}/in` },
      write(`${path}/in/new`, "x\n"),
      write(`${path}/other`, "edited\n"),
    ]),
  ];
  for (const path of ["z[", "z[/", "z*", "z*/", "d", "d/"]) {
    const rm: Op = { op: "rm", paths: [path], recursive: true, force: true };
    it(`refuses ${path}, even with force`, () =>
      expectAgreement({ start: "init", setup: ops, ops: [rm] }));
    it(`drops the index entries of ${path} with cached`, () =>
      expectAgreement({ start: "init", setup: ops, ops: [{ ...rm, cached: true }] }));
  }
});

describe("clean with a pathspec that is also a name", () => {
  const untracked = ["n[/x", "n[y", "n*/x", "nb", "nc/x"].map((path) => write(path, "x\n"));
  it.each(["n[", "n[/", "n[?", "n[*", "n*", "n[/."])("%s", async (path) => {
    const clean: Op = { op: "clean", directories: true, paths: [path] };
    await expectAgreement({ start: "init", setup: [...BASE, ...untracked], ops: [clean] });
  });

  it.each(["t*", "t*/", "c[x", "c[x/"])("keeps a directory in the place of %s", async (path) => {
    const name = path.replace("/", "");
    const ops: Op[] = [
      ...BASE,
      { op: "remove", path: name },
      write(`${name}/c/x`, "x\n"),
      { op: "status" },
      { op: "clean", directories: true, paths: [path] },
    ];
    await expectAgreement({ start: "init", ops });
  });
});
