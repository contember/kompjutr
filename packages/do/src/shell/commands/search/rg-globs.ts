// `rg -g`: globs with the rules of a line in a `.gitignore`, turned round.
//
// Without a `/` a glob names a file or directory at any depth; with one, a path
// from the working directory. The last glob that matches decides. A glob also
// decides about directories, and what it leaves out is not entered.
//
// ripgrep matches the bytes of a path: `?` and a class take one byte, so `é` is
// `??`. Here a string with one character per byte stands for them.

/** A glob rg refuses. */
export class GlobError extends Error {
  readonly code = "EGLOB";
}

type Verdict = "include" | "exclude" | null;

interface OverrideGlob {
  readonly pattern: RegExp;
  readonly verdict: "include" | "exclude";
  readonly onlyDirectories: boolean;
}

export class OverrideGlobs {
  readonly #globs: OverrideGlob[] = [];
  /** The globs that let files in, as typed, without spaces that do not count. */
  readonly including: string[] = [];

  get isEmpty(): boolean {
    return this.#globs.length === 0;
  }

  add(typed: string): void {
    let line = typed.endsWith("\\ ") ? typed : typed.trimEnd();
    if (line === "" || line.startsWith("#")) return;
    const glob = line;
    const isExcluded = line.startsWith("!");
    if (isExcluded || /^\\[!#]/.test(line)) line = line.slice(1);
    const isRooted = line.startsWith("/");
    if (isRooted) line = line.slice(1);
    const onlyDirectories = line.endsWith("/");
    if (onlyDirectories) line = line.slice(0, -1);
    if (!isRooted && !line.includes("/")) line = `**/${line}`;
    // What a directory holds, not the directory itself.
    if (line.endsWith("/**")) line = `${line}/*`;
    const verdict = isExcluded ? "exclude" : "include";
    const pattern = new GlobSource(line, typed).compile();
    this.#globs.push({ pattern, verdict, onlyDirectories });
    if (!isExcluded) this.including.push(glob);
  }

  /** `path` is relative to the working directory when it lies below it. */
  verdict(path: string, isDirectory: boolean): Verdict {
    const bytes = byteString(path);
    for (let index = this.#globs.length - 1; index >= 0; index--) {
      const glob = this.#globs[index];
      if (glob === undefined || (glob.onlyDirectories && !isDirectory)) continue;
      if (glob.pattern.test(bytes)) return glob.verdict;
    }
    return this.including.length > 0 && !isDirectory ? "exclude" : null;
  }
}

// Two stars and a separator, at the start of a glob.
const ANY_DIRECTORY = "(?:/?|.*/)";

interface Alternatives {
  /** The source before the `{`. */
  readonly before: string[];
  readonly branches: string[];
}

/** One glob to the source of a regular expression, as ripgrep's `globset` reads it. */
class GlobSource {
  #at = 0;
  /** The parts of the branch being read; `**` replaces the last one. */
  #parts: string[] = [];
  readonly #open: Alternatives[] = [];

  constructor(
    private readonly glob: string,
    private readonly typed: string,
  ) {}

  compile(): RegExp {
    const source = this.#parse();
    try {
      return new RegExp(`^${source}$`, "su");
    } catch {
      // A range whose ends are in order as characters, but not as bytes.
      throw this.#error("invalid range in a character class");
    }
  }

  #parse(): string {
    while (this.#at < this.glob.length) this.#next();
    if (this.#open.length > 0) {
      throw this.#error("unclosed alternate group; missing '}' (maybe escape '{' with '[{]'?)");
    }
    // Two stars by themselves match everything.
    if (this.#parts.length === 1 && this.#parts[0] === ANY_DIRECTORY) return ".*";
    return this.#parts.join("");
  }

  #next(): void {
    const char = String.fromCodePoint(this.glob.codePointAt(this.#at) ?? 0);
    const alternatives = this.#open.at(-1);
    if (char === "*") {
      this.#stars();
      return;
    }
    if (char === "[") {
      this.#parts.push(this.#class());
      return;
    }
    this.#at += char.length;
    if (char === "?") this.#parts.push("[^/]");
    else if (char === "{") {
      this.#open.push({ before: this.#parts, branches: [] });
      this.#parts = [];
    } else if (char === "}") {
      if (alternatives === undefined) {
        throw this.#error("unopened alternate group; missing '{' (maybe escape '}' with '[}]'?)");
      }
      alternatives.branches.push(this.#parts.join(""));
      // An empty branch is left out: `*.ts,` does not match `a.`.
      const branches = alternatives.branches.filter((branch) => branch !== "");
      this.#open.pop();
      this.#parts = alternatives.before;
      this.#parts.push(branches.length > 0 ? `(?:${branches.join("|")})` : "");
    } else if (char === "," && alternatives !== undefined) {
      alternatives.branches.push(this.#parts.join(""));
      this.#parts = [];
    } else if (char === "\\") {
      const point = this.glob.codePointAt(this.#at);
      if (point === undefined) throw this.#error("dangling '\\'");
      const quoted = String.fromCodePoint(point);
      this.#at += quoted.length;
      this.#parts.push(literal(quoted));
    } else this.#parts.push(literal(char));
  }

  /** `*` stays in a component; `**` crosses them only when it is a whole one. */
  #stars(): void {
    const before = this.glob.charAt(this.#at - 1);
    this.#at++;
    if (this.glob.charAt(this.#at) !== "*") {
      this.#parts.push("[^/]*");
      return;
    }
    this.#at++;
    const next = this.glob.charAt(this.#at);
    const isInBranch = this.#open.length > 0;
    if (this.#parts.length === 0 && !(isInBranch && before === "/")) {
      if (next !== "" && next !== "/") this.#parts.push("[^/]*");
      else {
        this.#at++;
        this.#parts.push(ANY_DIRECTORY);
      }
      return;
    }
    const isLast = next === "" || (isInBranch && (next === "," || next === "}"));
    if (before !== "/" || (!isLast && next !== "/")) {
      this.#parts.push("[^/]*");
      return;
    }
    if (!isLast) this.#at++;
    // `a/**/b`: the separator before the stars belongs to what they stand for.
    const replaced = this.#parts.pop();
    if (replaced === ANY_DIRECTORY) this.#parts.push(replaced);
    else this.#parts.push(isLast ? "/.*" : "(?:/|/.*/)");
  }

  #class(): string {
    const chars = Array.from(this.glob.slice(this.#at + 1));
    let index = 0;
    const isNegated = chars[0] === "!" || chars[0] === "^";
    if (isNegated) index++;
    let members = "";
    for (let isFirst = true; ; isFirst = false) {
      const low = chars[index++];
      if (low === undefined) throw this.#error("unclosed character class; missing ']'");
      if (low === "]" && !isFirst) break;
      const high = chars[index + 1];
      if (chars[index] !== "-" || high === undefined || high === "]") {
        members += classMember(low);
        continue;
      }
      index += 2;
      if ((low.codePointAt(0) ?? 0) > (high.codePointAt(0) ?? 0)) {
        throw this.#error(`invalid range; '${low}' > '${high}'`);
      }
      members += `${classMember(low)}-${classMember(high)}`;
    }
    this.#at += 1 + chars.slice(0, index).join("").length;
    // Unlike `?` and `*`, a class matches a `/` too.
    return `[${isNegated ? "^" : ""}${members}]`;
  }

  #error(reason: string): GlobError {
    return new GlobError(`error parsing glob '${this.typed}': ${reason}`);
  }
}

function byteString(text: string): string {
  if (/^[\x20-\x7e]*$/.test(text)) return text;
  return Array.from(new TextEncoder().encode(text), (byte) => String.fromCharCode(byte)).join("");
}

function literal(char: string): string {
  return /[\\^$.|?*+()[\]{}/]/.test(char) ? `\\${char}` : byteString(char);
}

function classMember(char: string): string {
  return /[\\\][^-]/.test(char) ? `\\${char}` : byteString(char);
}
