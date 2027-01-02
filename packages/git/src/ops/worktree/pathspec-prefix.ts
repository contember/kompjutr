// What a command line path owes to the current folder is a name, as in Git, never a pattern.
// Such a pathspec carries the length of that part in front, between NULs no path can hold.

import { GitError } from "../../common/errors.js";
import { joinPath, normalizePath, relativeTo } from "../../common/paths.js";

const PREFIXED = /^\0(\d+)\0/;
const GLOB = /[*?[\\]/;

export interface PathspecParts {
  path: string;
  /** How much of the path is compared as a name only. */
  literalLength: number;
}

export function pathspecParts(spec: string): PathspecParts {
  const marker = PREFIXED.exec(spec);
  if (marker === null) return { path: spec, literalLength: 0 };
  const path = spec.slice(marker[0].length);
  const literalLength = Number(marker[1]);
  if (literalLength > path.length) throw new GitError("EINVAL", "pathspec prefix exceeds its path");
  return { path, literalLength };
}

/** The repository path of a pathspec, without the mark of its literal part. */
export function pathspecPath(spec: string): string {
  return pathspecParts(spec).path;
}

export function hasGlobSyntax(spec: string): boolean {
  const { path, literalLength } = pathspecParts(spec);
  return GLOB.test(path.slice(literalLength));
}

/** As Git normalizes it: `a/.` and `a/b/..` end in a slash like `a/`. */
export function namesDirectory(raw: string): boolean {
  const last = raw.slice(raw.lastIndexOf("/") + 1);
  return last === "" || last === "." || last === "..";
}

/** The pathspec a command line path names, or null outside the repository. */
export function resolvePathspec(root: string, cwd: string, input: string): string | null {
  const absolute = input.startsWith("/");
  if (climbsAboveRoot(absolute ? "/" : normalizePath(cwd), input)) return null;
  const path = relativeTo(root, absolute ? normalizePath(input) : joinPath(cwd, input));
  if (path === null) return null;
  const folder = absolute ? "" : keptFolder(relativeTo(root, normalizePath(cwd)) ?? "", input);
  const literal = path === folder || folder === "" ? folder : `${folder}/`;
  // Without its closing slash, a pattern selects more.
  const closing = path !== "" && namesDirectory(input) && GLOB.test(path.slice(literal.length));
  const resolved = closing ? `${path}/` : path;
  return GLOB.test(literal) ? `\0${literal.length}\0${resolved}` : resolved;
}

/** As Git, and unlike a file system, which stays at its root. */
function climbsAboveRoot(from: string, input: string): boolean {
  let depth = from === "/" ? 0 : from.split("/").length - 1;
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
