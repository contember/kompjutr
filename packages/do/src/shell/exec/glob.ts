// Glob matching, and the lowering that decides whether SQLite can do it.
//
// Two dialects meet here and they disagree in one important place: SQLite's
// GLOB lets `*` cross a `/`, and a shell's does not. `ls /repo/*.ts` must not
// return `/repo/a/b.ts`. So a SQL GLOB is used to *narrow* — it is always a
// superset — and the exact answer is decided in JS.

import { GLOB_PATTERN_MAX_BYTES } from "../../fs/store/scan.js";

export { GLOB_PATTERN_MAX_BYTES };

interface Matcher {
  test(path: string): boolean;
}

/** fnmatch's rules (grep `--include`, the shell, find) or rg's `-g` globs. */
export type GlobDialect = "fnmatch" | "rg";

/** A glob rg refuses: fnmatch reads the same text quietly. */
export class GlobError extends Error {
  readonly code = "EGLOB";
}

/** Compile a pathname glob with Bash's default `globstar` and `dotglob` disabled. */
export function compileGlob(pattern: string): Matcher {
  return { test: buildRegExp(pattern, false, true, "fnmatch") };
}

/**
 * A matcher for `--include`/`-g`: matched against the basename when the
 * pattern has no `/`, and against the whole path when it does. That is what
 * both grep and rg do, and it is why `--include='*.ts'` finds nested files.
 */
export function compileIncludeGlob(pattern: string, dialect: GlobDialect): Matcher {
  const test = buildRegExp(pattern, true, false, dialect);
  if (!pattern.includes("/")) {
    return {
      test: (path: string) => test(path.slice(path.lastIndexOf("/") + 1)),
    };
  }
  return { test };
}

/**
 * `fnmatch` without `FNM_PATHNAME` or `FNM_PERIOD`, as find's `-name` and
 * `-path` use it: `*` and `?` cross `/`, a leading dot needs no literal
 * match, and a backslash quotes the next character.
 */
export function compileFnmatch(pattern: string, ignoreCase: boolean): Matcher {
  const regexp = new RegExp(`^${fnmatchSource(pattern, false)}$`, ignoreCase ? "isu" : "su");
  return { test: (value: string) => regexp.test(value) };
}

/**
 * The regular-expression source of an fnmatch pattern, unanchored. With
 * `lazy` a `*` matches as little as it can, so the first match a search finds
 * is the shortest one at its start; without it, the longest.
 */
export function fnmatchSource(pattern: string, lazy: boolean): string {
  let source = "";
  let index = 0;
  while (index < pattern.length) {
    const char = pattern.charAt(index);
    if (char === "\\" && index + 1 < pattern.length) {
      source += escapeLiteral(pattern.charAt(index + 1));
      index += 2;
      continue;
    }
    if (char === "*") {
      source += lazy ? ".*?" : ".*";
      index++;
      continue;
    }
    if (char === "?") {
      source += ".";
      index++;
      continue;
    }
    if (char === "[") {
      const bracket = translateBracket(pattern, index, "", "fnmatch");
      if (bracket !== null) {
        source += bracket.source;
        index = bracket.end;
        continue;
      }
    }
    source += escapeLiteral(char);
    index++;
  }
  return source;
}

function buildRegExp(
  pattern: string,
  recursiveStars: boolean,
  protectLeadingDots: boolean,
  dialect: GlobDialect,
): (value: string) => boolean {
  let source = "";
  let index = 0;
  let componentStart = true;
  while (index < pattern.length) {
    const char = pattern.charAt(index);
    if (char === "/") {
      source += "/";
      index++;
      componentStart = true;
      continue;
    }
    // A leading dot must be matched explicitly; a quoted one counts.
    const explicitDot = char === "." || (char === "\\" && pattern.charAt(index + 1) === ".");
    if (componentStart && protectLeadingDots && !explicitDot) source += "(?!\\.)";
    componentStart = false;
    if (char === "*") {
      if (recursiveStars && pattern.charAt(index + 1) === "*") {
        // `**` crosses separators; `**/` also matches zero directories.
        if (pattern.charAt(index + 2) === "/") {
          source += "(?:.*/)?";
          index += 3;
          componentStart = true;
          continue;
        }
        source += ".*";
        index += 2;
        continue;
      }
      source += "[^/]*";
      do index++;
      while (!recursiveStars && pattern.charAt(index) === "*");
      continue;
    }
    if (char === "?") {
      source += "[^/]";
      index++;
      continue;
    }
    if (char === "[") {
      // A bracket never matches the separator, negated or not.
      const bracket = translateBracket(pattern, index, "/", dialect);
      if (bracket !== null) {
        source += bracket.source;
        index = bracket.end;
        continue;
      }
      if (dialect === "rg") {
        throw new GlobError(
          `error parsing glob '${pattern}': unclosed character class; missing ']'`,
        );
      }
    }
    if (char === "\\" && index + 1 < pattern.length) {
      const quoted = pattern.charAt(index + 1);
      index += 2;
      // A quoted separator still separates components.
      if (quoted === "/") {
        source += "/";
        componentStart = true;
        continue;
      }
      source += escapeLiteral(quoted);
      continue;
    }
    source += escapeLiteral(char);
    index++;
  }
  const regexp = new RegExp(`^${source}$`, "u");
  return (value: string) => regexp.test(value);
}

function escapeLiteral(char: string): string {
  return /[\\^$.|?*+()[\]{}]/.test(char) ? `\\${char}` : char;
}

const CHARACTER_CLASSES: ReadonlyMap<string, string> = new Map([
  ["alnum", "0-9A-Za-z"],
  ["alpha", "A-Za-z"],
  ["blank", " \\t"],
  ["cntrl", "\\x00-\\x1f\\x7f"],
  ["digit", "0-9"],
  ["graph", "\\x21-\\x7e"],
  ["lower", "a-z"],
  ["print", "\\x20-\\x7e"],
  ["punct", "!-\\/:-@\\[-`{-~"],
  ["space", " \\t\\n\\v\\f\\r"],
  ["upper", "A-Z"],
  ["xdigit", "0-9A-Fa-f"],
]);

/**
 * A bracket expression starting at `pattern[open]`, as a RegExp class, or null
 * when it has no closing `]` and the `[` is literal. Follows fnmatch in the C
 * locale: `!` or `^` negates, a leading `]` is literal, a backslash quotes the
 * next character, `[:name:]` names a class, and a range whose end precedes its
 * start matches nothing rather than being an error. rg has no class names and
 * refuses such a range.
 */
function translateBracket(
  pattern: string,
  open: number,
  excluded: string,
  dialect: GlobDialect,
): { source: string; end: number } | null {
  const chars = Array.from(pattern.slice(open + 1));
  let index = 0;
  const negated = chars[0] === "!" || chars[0] === "^";
  if (negated) index++;
  let members = "";
  let first = true;
  let consumed = 1 + (negated ? 1 : 0);
  const take = (): string | undefined => {
    const char = chars[index++];
    if (char !== undefined) consumed += char.length;
    return char;
  };
  for (;;) {
    const char = chars[index];
    if (char === undefined) return null;
    if (char === "]" && !first) {
      take();
      break;
    }
    first = false;
    if (dialect === "fnmatch" && char === "[" && chars[index + 1] === ":") {
      const rest = chars.slice(index + 2).join("");
      const close = rest.indexOf(":]");
      if (close !== -1) {
        const name = rest.slice(0, close);
        members += CHARACTER_CLASSES.get(name) ?? "";
        for (let skip = 0; skip < Array.from(name).length + 4; skip++) take();
        continue;
      }
    }
    const marker = chars[index + 1];
    if (dialect === "fnmatch" && char === "[" && (marker === "=" || marker === ".")) {
      // An equivalence class or collating symbol of one character is that character.
      const member = chars[index + 2];
      if (member !== undefined && chars[index + 3] === marker && chars[index + 4] === "]") {
        members += classMember(member);
        for (let skip = 0; skip < 5; skip++) take();
        continue;
      }
    }
    // rg's globs take a backslash in a class as itself.
    const quotes = dialect === "fnmatch";
    let low = take();
    if (quotes && low === "\\" && chars[index] !== undefined) low = take();
    if (low === undefined) return null;
    if (chars[index] === "-" && chars[index + 1] !== undefined && chars[index + 1] !== "]") {
      take();
      let high = take();
      if (quotes && high === "\\" && chars[index] !== undefined) high = take();
      if (high === undefined) return null;
      const from = low.codePointAt(0) ?? 0;
      const to = high.codePointAt(0) ?? 0;
      if (from <= to) {
        members += `${classMember(low)}-${classMember(high)}`;
      } else if (dialect === "rg") {
        throw new GlobError(`error parsing glob '${pattern}': invalid range; '${low}' > '${high}'`);
      }
      continue;
    }
    members += classMember(low);
  }
  const exclusion = Array.from(excluded).map(classMember).join("");
  if (negated) return { source: `[^${members}${exclusion}]`, end: open + consumed };
  if (members === "") return { source: "[]", end: open + consumed };
  return {
    source: exclusion === "" ? `[${members}]` : `(?![${exclusion}])[${members}]`,
    end: open + consumed,
  };
}

function classMember(char: string): string {
  return /[\\\][^-]/.test(char) ? `\\${char}` : char;
}

/**
 * The SQL GLOB to narrow with, or null when the pattern would exceed the
 * platform's 50-byte ceiling and the caller must fall back to a scan.
 *
 * The returned pattern is deliberately *looser* than the shell's: `[^/]*`
 * has no SQL GLOB equivalent, so `*` is emitted as `*` and the caller
 * filters. Never the other way round — a tighter SQL pattern would drop
 * real matches before JS could see them.
 */
export function sqlGlobFor(absolutePattern: string): string | null {
  // SQLite's classes differ (`[^…]`, no `!`, no `[:name:]`, no escapes), so
  // every bracket expression and quoted metacharacter narrows as one `?`.
  let narrowed = "";
  let index = 0;
  while (index < absolutePattern.length) {
    const char = absolutePattern.charAt(index);
    if (char === "[") {
      narrowed += "?";
      index = translateBracket(absolutePattern, index, "/", "fnmatch")?.end ?? index + 1;
      continue;
    }
    if (char === "\\" && index + 1 < absolutePattern.length) {
      const quoted = absolutePattern.charAt(index + 1);
      narrowed += /[*?[]/.test(quoted) ? "?" : quoted;
      index += 2;
      continue;
    }
    narrowed += char;
    index++;
  }
  const bytes = new TextEncoder().encode(narrowed).length;
  return bytes > GLOB_PATTERN_MAX_BYTES ? null : narrowed;
}

/**
 * `value` quoted so every character of it matches only itself. Unquoted source
 * text keeps its `]`, which may close a class the word opened.
 */
export function escapeGlob(value: string, quoted = true): string {
  return value.replace(quoted ? /[*?[\]\\]/g : /[*?[\\]/g, (match) => `\\${match}`);
}

/**
 * Whether `pattern` has a `*`, `?`, or `[` with a `]` somewhere after it, none
 * quoted by a backslash: Bash's `glob_pattern_p`.
 */
export function hasGlobMetacharacter(pattern: string): boolean {
  let open = false;
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern.charAt(index);
    if (char === "\\") index++;
    else if (char === "*" || char === "?" || (open && char === "]")) return true;
    else if (char === "[") open = true;
  }
  return false;
}

/**
 * `pattern` cut after the last `/` before its first unquoted metacharacter: the
 * directory it names, unquoted and with its slashes, and the pattern below it.
 */
export function splitLiteralDirectory(pattern: string): { typed: string; rest: string } {
  let literal = "";
  let typed = "";
  let end = 0;
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern.charAt(index);
    if (char === "*" || char === "?" || char === "[") break;
    if (char === "\\" && index + 1 < pattern.length) index++;
    literal += pattern.charAt(index);
    if (pattern.charAt(index) !== "/") continue;
    typed = literal;
    end = index + 1;
  }
  return { typed, rest: pattern.slice(end) };
}
