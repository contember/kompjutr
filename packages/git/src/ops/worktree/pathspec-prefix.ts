// What a command line path owes to the current folder is a name, as in Git, never a pattern.

import { joinPath, normalizePath, relativeTo } from "../../common/paths.js";

const GLOB = /[*?[\\]/;

/** A pathspec whose first `literalLength` characters are compared as a name only. */
export class FolderPathspec {
  constructor(
    readonly path: string,
    readonly literalLength: number,
  ) {}
}

/** A type of its own, so that no comparison can take the folder's part for a pattern unnoticed. */
export type Pathspec = string | FolderPathspec;

export function isPathspec(value: unknown): value is Pathspec {
  return typeof value === "string" || value instanceof FolderPathspec;
}

export function pathspecPath(spec: Pathspec): string {
  return typeof spec === "string" ? spec : spec.path;
}

/** Without the repeated ones. */
export function uniquePathspecs(specs: Iterable<Pathspec>): Pathspec[] {
  const unique = new Map<string, Pathspec>();
  for (const spec of specs) {
    const literalLength = typeof spec === "string" ? 0 : spec.literalLength;
    const key = `${literalLength} ${pathspecPath(spec)}`;
    if (!unique.has(key)) unique.set(key, spec);
  }
  return [...unique.values()];
}

export function hasGlobSyntax(spec: Pathspec): boolean {
  return GLOB.test(typeof spec === "string" ? spec : spec.path.slice(spec.literalLength));
}

/** `dir` for `dir/`; a pattern keeps its slash, which changes what it selects. */
export function withoutClosingSlash(spec: Pathspec): Pathspec {
  const path = pathspecPath(spec);
  if (!path.endsWith("/") || hasGlobSyntax(spec)) return spec;
  const name = path.replace(/\/+$/, "");
  return typeof spec === "string"
    ? name
    : new FolderPathspec(name, Math.min(spec.literalLength, name.length));
}

/** As Git normalizes it: `a/.` and `a/b/..` end in a slash like `a/`. */
export function namesDirectory(raw: string): boolean {
  const last = raw.slice(raw.lastIndexOf("/") + 1);
  return last === "" || last === "." || last === "..";
}

/** The pathspec a command line path names, or null outside the repository. */
export function resolvePathspec(root: string, cwd: string, input: string): Pathspec | null {
  const spec = resolveDirectoryPathspec(root, cwd, input);
  return spec === null ? null : withoutClosingSlash(spec);
}

/** The same with its closing slash kept, for a caller that must not take a file for it. */
export function resolveDirectoryPathspec(
  root: string,
  cwd: string,
  input: string,
): Pathspec | null {
  const absolute = input.startsWith("/");
  const current = absolute ? "" : (relativeTo(root, normalizePath(cwd)) ?? "");
  if (climbsAboveRoot(current, input)) return null;
  const path = relativeTo(root, absolute ? normalizePath(input) : joinPath(cwd, input));
  if (path === null) return null;
  const folder = keptFolder(current, input);
  const literal = path === folder || folder === "" ? folder : `${folder}/`;
  const resolved = path !== "" && namesDirectory(input) ? `${path}/` : path;
  return GLOB.test(literal) || literal.startsWith(":")
    ? new FolderPathspec(resolved, literal.length)
    : resolved;
}

/** As Git: a path that leaves the repository is refused also when it comes back. */
function climbsAboveRoot(folder: string, input: string): boolean {
  let depth = folder === "" ? 0 : folder.split("/").length;
  for (const segment of input.split("/")) {
    if (segment === "" || segment === ".") continue;
    depth += segment === ".." ? -1 : 1;
    if (depth < 0) return true;
  }
  return false;
}

/** The part of the current folder that the `..` of the input leave. */
function keptFolder(folder: string, input: string): string {
  const segments = folder === "" ? [] : folder.split("/");
  let kept = segments.length;
  let depth = kept;
  for (const segment of input.split("/")) {
    if (segment === "" || segment === ".") continue;
    depth = segment === ".." ? Math.max(depth - 1, 0) : depth + 1;
    kept = Math.min(kept, depth);
  }
  return segments.slice(0, kept).join("/");
}
