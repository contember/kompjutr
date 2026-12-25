import { describe, expect, it } from "vitest";

import { unicodeSource } from "../../packages/do/src/shell/commands/sed/unicode-source.js";

const PARTS = String.raw`\- \_ \w \d \b \c \c_ \c9 \cA \x4 \x41 \u \u0041 \y \p \/ \\ \. \0 \01 \1 { } {2} {,2} [ ] [^ - a u 1 ^ $ . * + ? ( ) | é \é`;
const LETTERS = [..."au1-_{}[]\\écypA4,/.\u0000\u0001\b "];

describe("unicodeSource", () => {
  it("keeps the meaning of every pattern that is valid only without the u flag", () => {
    let seed = 7;
    const next = (limit: number): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return Math.floor((seed / 2_147_483_648) * limit);
    };
    const draw = (from: readonly string[], most: number): string =>
      Array.from({ length: 1 + next(most) }, () => from[next(from.length)]).join("");
    const compiled = (source: string, flags: string): RegExp | null => {
      try {
        return new RegExp(source, flags);
      } catch {
        return null;
      }
    };
    const parts = PARTS.split(" ");
    const texts = Array.from({ length: 40 }, () => draw(LETTERS, 9));
    let compared = 0;
    for (let round = 0; round < 10_000; round++) {
      const source = draw(parts, 7);
      const loose = compiled(source, "g");
      if (compiled(source, "gu") !== null) continue;
      const strict = compiled(unicodeSource(source), "gu");
      if (loose === null || strict === null) {
        // Only a backreference to no group is refused on top.
        expect(strict === null && (loose === null || source.includes("\\1")), source).toBe(true);
        continue;
      }
      const results = (pattern: RegExp): unknown[] =>
        texts.map((text) => [...text.matchAll(pattern)].map((match) => [match.index, ...match]));
      expect(results(strict), source).toEqual(results(loose));
      compared++;
    }
    expect(compared).toBeGreaterThan(2_000);
  });
});
