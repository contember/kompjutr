import { utf8, utf8Decoder } from "../../common/bytes.js";
import { GitError } from "../../common/errors.js";
import { comparePaths } from "../../common/streams.js";
import { type ByteGlobPattern, compileByteGlob } from "../../ignore/pattern.js";
import { hasGlobSyntax, isPathspec, namesDirectory, type Pathspec } from "./pathspec-prefix.js";

export const MAX_LS_FILES_WILDCARD_TOKENS = 4_096;
export const MAX_LS_FILES_MATCHER_WORK = 32 * 1024 * 1024;
export const LS_FILES_INDEX_PAGE = 256;

export interface LsFilesLimits {
  maxWildcardTokens?: number;
  maxMatcherWork?: number;
}

export interface LsFilesOptions {
  paths?: readonly Pathspec[];
  limits?: LsFilesLimits;
}

interface ResolvedLimits {
  maxWildcardTokens: number;
  maxMatcherWork: number;
}

interface LiteralPathspec {
  kind: "literal";
  path: string;
  bytes: Uint8Array;
  directoryOnly: boolean;
  exact: boolean;
}

interface GlobPathspec {
  kind: "glob";
  pattern: ByteGlobPattern;
}

type ReadPathspec = LiteralPathspec | GlobPathspec;

/** The mode tells a submodule, which `sub/` names as well as a directory. */
export interface PathspecRow {
  readonly path: string;
  readonly mode?: string | number;
}

function isGitlink(mode: PathspecRow["mode"]): boolean {
  return mode === 0o160000 || mode === "160000";
}

/** A compiled default pathspec and the indexed prefixes that can cover it. */
export class CompiledReadPathspec {
  readonly scanPrefixes: readonly string[] | null;
  readonly #all: boolean;
  readonly #patterns: readonly ReadPathspec[];
  readonly #limits: ResolvedLimits;
  #matchedWork = 0;

  constructor(
    all: boolean,
    patterns: readonly ReadPathspec[],
    scanPrefixes: readonly string[] | null,
    limits: ResolvedLimits,
  ) {
    this.#all = all;
    this.#patterns = patterns;
    this.scanPrefixes = scanPrefixes;
    this.#limits = limits;
  }

  /** Filter bounded source rows, deduplicate conflict stages, and restore Git byte order. */
  collect(rows: Iterable<PathspecRow>): string[] {
    const unique = new Set<string>();
    const out: string[] = [];
    let matcherWork = 0;

    for (const { path, mode } of rows) {
      if (unique.has(path)) continue;

      let matched = this.#all;
      if (!matched) {
        const bytes = utf8.encode(path);
        for (const pattern of this.#patterns) {
          const result =
            pattern.kind === "literal"
              ? matchLiteral(pattern, bytes, mode, this.#limits.maxMatcherWork - matcherWork)
              : pattern.pattern.match(bytes, this.#limits.maxMatcherWork - matcherWork);
          matcherWork += result.work;
          if (matcherWork > this.#limits.maxMatcherWork) {
            throw tooBig("matcher work", this.#limits.maxMatcherWork);
          }
          if (result.matched) {
            matched = true;
            break;
          }
        }
      }
      if (!matched) continue;

      unique.add(path);
      out.push(path);
    }
    out.sort(comparePaths);
    return out;
  }

  /** Match one path while bounding cumulative work across a streaming operation. */
  matches(path: string, mode?: PathspecRow["mode"]): boolean {
    if (this.#all) return true;
    const bytes = utf8.encode(path);
    for (const pattern of this.#patterns) {
      const result =
        pattern.kind === "literal"
          ? matchLiteral(pattern, bytes, mode, this.#limits.maxMatcherWork - this.#matchedWork)
          : pattern.pattern.match(bytes, this.#limits.maxMatcherWork - this.#matchedWork);
      this.#matchedWork += result.work;
      if (this.#matchedWork > this.#limits.maxMatcherWork) {
        throw tooBig("matcher work", this.#limits.maxMatcherWork);
      }
      if (result.matched) return true;
    }
    return false;
  }
}

export function compileReadPathspec(options?: LsFilesOptions): CompiledReadPathspec {
  const input = runtimeOptions(options);
  const limits = resolveLimits(input.limits);
  const paths = input.paths;
  if (paths === undefined || paths.length === 0) {
    return new CompiledReadPathspec(true, [], null, limits);
  }
  const patterns: ReadPathspec[] = [];
  let all = false;
  let wildcardTokens = 0;

  for (let index = 0; index < paths.length; index++) {
    const raw = Reflect.get(paths, index);
    if (!isPathspec(raw)) {
      throw new GitError("EINVAL", "ls-files paths must be strings");
    }
    if (raw === "") throw new GitError("EINVAL", "empty ls-files pathspec");
    const { path, literalLength } = typeof raw === "string" ? { path: raw, literalLength: 0 } : raw;
    if (literalLength === 0 && /^[/:]/.test(path)) throw unsupportedPathspec();

    validatedUtf8Length(path);

    const normalized = canonicalPathspec(path);
    if (literalLength > 0 && normalized !== path) throw unsupportedPathspec();
    if (normalized === "." || normalized === "") {
      all = true;
      continue;
    }

    const additionalStructure = wildcardStructure(normalized);
    if (additionalStructure > limits.maxWildcardTokens - wildcardTokens) {
      throw tooBig("wildcard structure", limits.maxWildcardTokens);
    }
    wildcardTokens += additionalStructure;

    // Git compares the letters first; a pattern it cannot parse then matches nothing.
    if (addLiteral(patterns, normalized)) all = true;
    if (literalLength > 0 && !hasGlobSyntax(raw)) continue;
    const pattern =
      normalized.slice(0, literalLength).replace(/[*?[\\]/g, "\\$&") +
      normalized.slice(literalLength);
    const glob = compileByteGlob(utf8.encode(pattern), { slashSensitive: false });
    if (glob === null) continue;

    if (glob.literal === null) {
      patterns.push({ kind: "glob", pattern: glob });
      continue;
    }

    if (normalized.includes("\\")) addExact(patterns, utf8Decoder.decode(glob.literal));
  }

  const hasGlob = patterns.some((pattern) => pattern.kind === "glob");
  let scanPrefixes: readonly string[] | null = null;
  if (!all && !hasGlob) {
    scanPrefixes = coalescedPaths(patterns);
  }
  return new CompiledReadPathspec(all, patterns, scanPrefixes, limits);
}

function matchLiteral(
  pattern: LiteralPathspec,
  path: Uint8Array,
  mode: PathspecRow["mode"],
  maxWork: number,
): { matched: boolean; work: number } {
  let work = 1;
  if (work > maxWork || path.byteLength < pattern.bytes.byteLength) {
    return { matched: false, work };
  }
  for (let index = 0; index < pattern.bytes.byteLength; index++) {
    work++;
    if (work > maxWork) return { matched: false, work };
    if (path[index] !== pattern.bytes[index]) return { matched: false, work };
  }
  work++;
  if (work > maxWork) return { matched: false, work };
  if (path.byteLength === pattern.bytes.byteLength) {
    return { matched: !pattern.directoryOnly || isGitlink(mode), work };
  }
  return { matched: !pattern.exact && path[pattern.bytes.byteLength] === 0x2f, work };
}

function runtimeOptions(options: unknown): {
  paths: readonly unknown[] | undefined;
  limits: unknown;
} {
  if (options === undefined) return { paths: undefined, limits: undefined };
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new GitError("EINVAL", "ls-files options must be an object");
  }
  for (const key of ["cached", "others", "excludeStandard", "excludeRoots"]) {
    if (Reflect.has(options, key)) {
      throw new GitError("EINVAL", "ls-files worktree selection requires a worktree");
    }
  }
  const paths = Reflect.get(options, "paths");
  if (paths !== undefined && !Array.isArray(paths)) {
    throw new GitError("EINVAL", "ls-files paths must be an array");
  }
  return { paths, limits: Reflect.get(options, "limits") };
}

function resolveLimits(limits: unknown): ResolvedLimits {
  if (
    limits !== undefined &&
    (typeof limits !== "object" || limits === null || Array.isArray(limits))
  ) {
    throw new GitError("EINVAL", "ls-files limits must be an object");
  }
  return {
    maxWildcardTokens: boundedLimit(
      limitValue(limits, "maxWildcardTokens"),
      MAX_LS_FILES_WILDCARD_TOKENS,
      "wildcard token",
    ),
    maxMatcherWork: boundedLimit(
      limitValue(limits, "maxMatcherWork"),
      MAX_LS_FILES_MATCHER_WORK,
      "matcher work",
    ),
  };
}

function limitValue(limits: unknown, key: string): number | undefined {
  if (limits === undefined) return undefined;
  if (typeof limits !== "object" || limits === null) {
    throw new GitError("EINVAL", "ls-files limits must be an object");
  }
  const value = Reflect.get(limits, key);
  if (value === undefined) return undefined;
  if (typeof value !== "number") {
    throw new GitError("EINVAL", "ls-files limits must be numbers");
  }
  return value;
}

function boundedLimit(value: number | undefined, hard: number, label: string): number {
  if (value === undefined) return hard;
  if (!Number.isSafeInteger(value) || value < 0 || value > hard) {
    throw new GitError("EINVAL", `ls-files ${label} limit must be from 0 to ${hard}`);
  }
  return value;
}

function coalescedPaths(patterns: readonly ReadPathspec[]): string[] {
  const ordered: string[] = [];
  for (const pattern of patterns) {
    if (pattern.kind === "literal") ordered.push(pattern.path);
  }
  ordered.sort(comparePaths);
  const out: string[] = [];
  const retained = new Set<string>();
  for (const path of ordered) {
    if (retained.has(path)) continue;
    let covered = false;
    let slash = path.indexOf("/");
    while (slash >= 0) {
      if (retained.has(path.slice(0, slash))) {
        covered = true;
        break;
      }
      slash = path.indexOf("/", slash + 1);
    }
    if (covered) continue;
    retained.add(path);
    out.push(path);
  }
  return out;
}

export function unsupportedPathspec(): GitError {
  return new GitError("EINVAL", "unsupported leading ls-files pathspec syntax");
}

function tooBig(resource: string, limit: number): GitError {
  return new GitError("E2BIG", `ls-files ${resource} exceeds ${limit}`);
}

function addLiteral(patterns: ReadPathspec[], literal: string): boolean {
  const directoryOnly = literal.endsWith("/");
  const path = directoryOnly ? literal.slice(0, -1) : literal;
  if (path === "" || path === ".") return true;
  patterns.push({ kind: "literal", path, bytes: utf8.encode(path), directoryOnly, exact: false });
  return false;
}

function addExact(patterns: ReadPathspec[], path: string): void {
  patterns.push({
    kind: "literal",
    path,
    bytes: utf8.encode(path),
    directoryOnly: false,
    exact: true,
  });
}

export function canonicalPathspec(raw: string): string {
  const directoryOnly = namesDirectory(raw);
  const segments: string[] = [];
  for (const segment of raw.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) {
        throw new GitError("EINVAL", "ls-files pathspec escapes the repository");
      }
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  if (segments.length === 0) return ".";
  const normalized = segments.join("/");
  return directoryOnly ? `${normalized}/` : normalized;
}

function validatedUtf8Length(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index++) {
    const unit = value.charCodeAt(index);
    if (unit === 0) throw new GitError("EINVAL", "ls-files pathspec contains NUL");
    if (unit < 0x80) bytes++;
    else if (unit < 0x800) bytes += 2;
    else if (unit >= 0xd800 && unit <= 0xdbff) {
      const low = value.charCodeAt(index + 1);
      if (low < 0xdc00 || low > 0xdfff) {
        throw new GitError("EINVAL", "ls-files pathspec is not canonical UTF-16");
      }
      bytes += 4;
      index++;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      throw new GitError("EINVAL", "ls-files pathspec is not canonical UTF-16");
    } else bytes += 3;
    if (!Number.isSafeInteger(bytes)) {
      throw new GitError("E2BIG", "ls-files pathspec byte length overflows");
    }
  }
  return bytes;
}

function wildcardStructure(pattern: string): number {
  let tokens = 0;
  for (let index = 0; index < pattern.length; index++) {
    const unit = pattern.charCodeAt(index);
    if (unit === 0x2a || unit === 0x3f || unit === 0x5b || unit === 0x5c) tokens++;
  }
  return tokens;
}
