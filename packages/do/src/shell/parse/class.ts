// Where a `[...]` bracket class in unquoted source closes. Bash forms a class
// after expansion and quote removal, so the scan steps over escapes, quotes,
// and expansions to find the `]`, and reports whether any was inside: then
// only the `[` is a glob character, and the rest of the class is read as the
// word's ordinary parts.

import { readOperator } from "./operators.js";

const BLANKS = new Set([" ", "\t", "\r", "\n"]);

/**
 * The closing `]` of the class opened at `open`, or null when it does not
 * close within the word. `whole` is false when the class holds an escape, a
 * quote, or an expansion. A class skips `[:name:]`, `[=c=]`, and `[.c.]` and
 * never spans a path separator, nor in a plain word a blank or an operator.
 * Inside `${…}` (`stops` set) it ends at a character of `stops`, and at a
 * blank unless the word is a `pattern`, which does not split.
 */
export function classAt(
  source: string,
  open: number,
  stops: string,
  pattern: boolean,
): { readonly close: number; readonly whole: boolean } | null {
  let index = open + 1;
  if (source.charAt(index) === "!" || source.charAt(index) === "^") index++;
  if (source.charAt(index) === "]") index++; // A leading `]` is a literal member.
  let whole = true;
  const ends = (at: number): boolean => {
    const char = source.charAt(at);
    if (stops !== "") return stops.includes(char) || (!pattern && BLANKS.has(char));
    return char === "/" || BLANKS.has(char) || readOperator(source, at) !== null;
  };
  while (index < source.length) {
    const char = source.charAt(index);
    if (char === "]") return { close: index, whole };
    if (ends(index)) return null;
    const kind = source.charAt(index + 1);
    if (char === "[" && kind !== "" && ":=.".includes(kind)) {
      const close = source.indexOf(`${kind}]`, index + 2);
      let at = index + 2;
      while (at < close && !ends(at)) at++;
      if (close !== -1 && at === close) {
        index = close + 2;
        continue;
      }
    }
    const skipped = skipQuoted(source, index);
    if (skipped === null) return null;
    if (skipped > index + 1 || "$`'\"\\".includes(char)) whole = false;
    index = skipped;
  }
  return null;
}

/**
 * The index past an escape, a quoted span, or an expansion starting at
 * `index`, the next index for any other character, or null when it does not
 * close. Only the extent matters here; the word scanner reads the content.
 */
function skipQuoted(source: string, index: number): number | null {
  const char = source.charAt(index);
  const next = source.charAt(index + 1);
  if (char === "\\") return next === "" ? null : index + 2;
  if (char === "'") return after(source.indexOf("'", index + 1));
  if (char === "`") return closing(source, index + 1, "`");
  if (char === '"') return closing(source, index + 1, '"');
  if (char === "$" && next === "(") return balanced(source, index + 1, "(", ")");
  if (char === "$" && next === "{") return balanced(source, index + 1, "{", "}");
  return index + 1;
}

function after(close: number): number | null {
  return close === -1 ? null : close + 1;
}

/** Past the next unescaped `quote` from `start`. */
function closing(source: string, start: number, quote: string): number | null {
  for (let index = start; index < source.length; index++) {
    const char = source.charAt(index);
    if (char === "\\") index++;
    else if (char === quote) return index + 1;
  }
  return null;
}

/** Past the `close` that balances the `open` at `start`, stepping over quotes. */
function balanced(source: string, start: number, open: string, close: string): number | null {
  let depth = 0;
  for (let index = start; index < source.length; ) {
    const char = source.charAt(index);
    if (char === open) depth++;
    if (char === close && --depth === 0) return index + 1;
    if (char === "\\" || char === "'" || char === '"' || char === "`") {
      const skipped = skipQuoted(source, index);
      if (skipped === null) return null;
      index = skipped;
      continue;
    }
    index++;
  }
  return null;
}
