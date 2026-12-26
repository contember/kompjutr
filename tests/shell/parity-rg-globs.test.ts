// `rg -g` against real ripgrep. A glob that lets too little through makes a
// search answer that a text is not there although it is.
import { afterAll, describe, expect, it } from "vitest";
import { agree, ParityFixture, REAL_RG } from "../helpers/parity.js";

const PATHS = [
  "[slug]/x.astro",
  "a-b.ts",
  "a5.ts",
  "a^b.ts",
  "ab.ts",
  "ac.ts",
  "az.ts",
  "lib/pages/four.astro",
  "pages/deep/three.astro",
  "pages/one.astro",
  "pages/style.css",
  "pages/two.astro",
  "pages/x.yml",
  "src/a.ts",
  "src/b.js",
  "{x}.ts",
  "\u00e9.ts",
  "\u65e5.ts",
];
const fixture = REAL_RG
  ? new ParityFixture(Object.fromEntries(PATHS.map((path) => [path, "needle\n"])))
  : null;
const NESTED = ["b.ts", "dist/o.js", "pkg/app/b.ts", "pkg/app/dist/o.js", "pkg/app/src/q.ts"];
const below = REAL_RG
  ? new ParityFixture(
      Object.fromEntries([...NESTED, "pkg/app2/src/q.ts"].map((path) => [path, "needle\n"])),
      "pkg/app",
    )
  : null;
afterAll(() => {
  fixture?.cleanup();
  below?.cleanup();
});

describe.skipIf(!REAL_RG)("rg -g selects what ripgrep selects", () => {
  async function compare(globs: readonly string[], path: string) {
    if (fixture === null) throw new Error("no fixture");
    const flags = globs.flatMap((glob) => ["-g", glob]);
    return fixture.compare("rg", "-l", "needle", ...flags, path);
  }

  it.each([
    [["!pages/*.astro", "pages/one.astro"], "pages"],
    [["pages/one.astro", "!pages/*.astro"], "pages"],
    [["*.astro", "!pages/**", "pages/one.astro"], "."],
    [["!pages", "pages/one.astro"], "."],
    [["!pages/", "*.astro"], "{root}"],
    [["{root}/pages/**.astro"], "{root}"],
    [["pages/**.astro"], "."],
    [["pages/**/*.astro"], "."],
    [["**/pages/*.astro"], "."],
    [["/pages/*.astro"], "."],
    [["/*.ts"], "."],
    [["pages/**"], "."],
    [["**"], "."],
    [["*.astro"], "[slug]"],
    [["*.astro"], "{root}/[slug]"],
    [["\\[slug\\]/*.astro"], "."],
    [["*.{astro,yml}"], "pages"],
    [["{pages,src}/*.{astro,js}"], "."],
    [["*.{astro,{css,yml}}"], "pages"],
    [["!*.{astro,yml}"], "pages"],
    [["[{]x[}].ts"], "."],
    [["{}"], "."],
    [["*.css"], "pages/one.astro"],
    [["*.css "], "pages"],
    [["src/*.ts"], "./src"],
    [["src/*.ts"], "././src"],
    [["src/*.ts"], "./././src"],
    [["src/*.ts"], "{root}/src"],
  ])("%j in %s", async (globs, path) => {
    agree(await compare(globs, path));
  });

  it.each([
    "a[a-c].ts",
    "a[!a-c].ts",
    "a[^a-c].ts",
    "a[!0-9^-].ts",
    "a[a-b5-6].ts",
    "a[b-].ts",
    "src[!a]*",
    "src[+-9]a.ts",
    "![a-c]*.ts",
    "?.ts",
    "??.ts",
    "???.ts",
    "[\u00e9][\u00e9].ts",
    "[a-\u00e9]*.ts",
    "\\\u00e9.ts",
    "{\u00e9,ab}.ts",
  ])("a class with a range or a negation: %s", async (glob) => {
    const parity = await compare([glob], ".");
    agree(parity);
  });

  // ripgrep takes the working directory off each path, also below a directory above it.
  it.each([
    ["src/*.ts", "{root}"],
    ["src/**", "{root}/pkg"],
    ["/*.ts", "{root}"],
    ["!dist/**", "{root}"],
    ["!/dist", "{root}"],
    ["app/*.ts", "{root}"],
    ["pkg/app/src/*.ts", "{root}"],
    ["src/*.ts", "../.."],
    ["src/*.ts", "{root}/pkg/app"],
    ["src/*.ts", "{root}/pkg/app2"],
    ["**", "{root}"],
  ])("from a directory below: %s in %s", async (glob, path) => {
    if (below === null) throw new Error("no fixture");
    agree(await below.compare("rg", "-l", "needle", "-g", glob, path));
  });

  it.each(["*.{astro", "*.astro}", "a\\"])("refuses %s", async (glob) => {
    const parity = await compare([glob], ".");
    agree(parity);
    expect(parity.ours.stderr).toBe(parity.real.stderr);
  });
});
