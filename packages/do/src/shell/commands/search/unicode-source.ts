const CLASS_ESCAPE = /^\\[dDsSwW]$/;

/**
 * Respells a `RegExp` source that only the grammar without the `u` flag accepts, such as
 * `\-` or a bare `{`, so that it means the same with it. Without the flag a pattern
 * matches halves of a character above U+FFFF, and an edit can leave one behind.
 */
export function unicodeSource(source: string): string {
  let out = "";
  let index = 0;
  while (index < source.length) {
    const char = source.charAt(index);
    if (char === "\\") {
      const text = escapeAt(source, index);
      out += respell(text, false);
      index += text.length;
    } else if (char === "[") {
      const end = classEnd(source, index);
      out += respellClass(source.slice(index, end));
      index = end;
    } else if (char === "{") {
      const counted = /^\{\d+(?:,\d*)?\}/.exec(source.slice(index))?.[0];
      out += counted ?? "\\{";
      index += counted?.length ?? 1;
    } else {
      out += char === "]" || char === "}" ? `\\${char}` : char;
      index++;
    }
  }
  return out;
}

function escapeAt(source: string, index: number): string {
  const long = /^\\(?:x[0-9A-Fa-f]{2}|u[0-9A-Fa-f]{4}|c[A-Za-z]|0[0-7]{1,2})/.exec(
    source.slice(index, index + 6),
  );
  return long?.[0] ?? source.slice(index, index + 2);
}

function respell(token: string, inClass: boolean): string {
  if (token.startsWith("\\0")) {
    return `\\x${Number.parseInt(token.slice(1), 8).toString(16).padStart(2, "0")}`;
  }
  if (token.length !== 2) return token;
  const char = token.charAt(1);
  // A `\c` without its letter is the two characters.
  if (char === "c") return "\\\\c";
  const known = inClass ? /[-^$\\.*+?()[\]{}|/dDsSwWbtnrfv]/ : /[\^$\\.*+?()[\]{}|/dDsSwWbBtnrfv]/;
  return known.test(char) ? token : char;
}

function classEnd(source: string, open: number): number {
  let index = open + 1;
  while (index < source.length && source.charAt(index) !== "]") {
    index += source.charAt(index) === "\\" ? 2 : 1;
  }
  return index + 1;
}

function respellClass(text: string): string {
  let index = text.startsWith("[^") ? 2 : 1;
  let out = text.slice(0, index);
  const last = text.length - 1;
  const atom = (): string => {
    const point = text.codePointAt(index) ?? 0;
    const raw = text.charAt(index) === "\\" ? escapeAt(text, index) : String.fromCodePoint(point);
    index += raw.length;
    return raw.startsWith("\\") ? respell(raw, true) : raw;
  };
  while (index < last) {
    const from = atom();
    out += from;
    if (text.charAt(index) !== "-" || index + 1 >= last) continue;
    index++;
    const to = atom();
    // `[\w-x]` is no range: the grammar without the flag reads the `-` as itself.
    out += `${CLASS_ESCAPE.test(from) || CLASS_ESCAPE.test(to) ? "\\-" : "-"}${to}`;
  }
  return `${out}]`;
}
