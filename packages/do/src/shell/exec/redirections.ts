import { filesystemError } from "../../fs/errors.js";
import { dirname } from "../../fs/path.js";
import type { Stat } from "../../fs/types.js";
import type { ArgumentPart, PlannedRedirection } from "../plan/types.js";
import { ExpansionFailure, expandTarget, expandText } from "./arguments.js";
import { type ByteStream, close, isAsyncByteStream, unlessEmpty } from "./bytes.js";
import type { DiagnosticPort } from "./compound/frame.js";
import type { BoundedFs } from "./context.js";
import { strerror } from "./errno.js";
import { DROPPED, type ShellExpansion } from "./expansion/shell-expansion.js";
import { resolve, resolveName } from "./files/directory.js";
import type {
  FileDestination,
  HeldChunk,
  InputFile,
  OutputDestination,
  ResolvedRedirections,
  StdinSource,
} from "./routing-types.js";
import { diagnosticsFor, releaseDiagnostics, stageOutput } from "./stage-output.js";

const ENCODER = new TextEncoder();

/** A redirection target the filesystem refused; keeps the error's `code`. */
export class RedirectionFailure extends Error {
  readonly code: string;

  constructor(
    readonly operand: string,
    failure: Error & { readonly code: string },
    /** The stderr bound before the target, where Bash reports the failure. */
    readonly stderr: OutputDestination,
  ) {
    super(failure.message);
    this.code = failure.code;
  }
}

/** Bash names a refused target as typed; other failures keep the command's prefix. */
export function redirectionDiagnostic(
  error: Error & { readonly code: string },
  label: { readonly name: string; readonly location: string },
): string {
  if (error instanceof RedirectionFailure) {
    return `${label.location}: ${error.operand}: ${strerror(error)}`;
  }
  return `${label.name}: ${error.message}`;
}

export class UpstreamError extends Error {
  constructor(readonly original: unknown) {
    super("redirect upstream failed");
  }
}

function protectUpstream(stream: ByteStream): ByteStream {
  if (!isAsyncByteStream(stream)) {
    return (function* (): ByteStream {
      try {
        yield* stream;
      } catch (error) {
        throw new UpstreamError(error);
      }
    })();
  }
  return (async function* (): ByteStream {
    try {
      for await (const chunk of stream) yield chunk;
    } catch (error) {
      throw new UpstreamError(error);
    }
  })();
}

/**
 * An unquoted target expanded to no field or several; Bash names it as typed,
 * on the stderr bound so far: the shell's own, or dropped by `2>/dev/null`.
 */
export class AmbiguousRedirect extends Error {
  constructor(
    readonly spelling: string,
    readonly dropped: boolean,
  ) {
    super(`${spelling}: ambiguous redirect`);
  }
}

/**
 * A target that could not expand. Bash ends the shell for an output target
 * but only fails the command for an input target or here-text.
 */
export class TargetExpansionFailure extends Error {
  constructor(
    readonly failure: ExpansionFailure,
    readonly fatal: boolean,
  ) {
    super(failure.message);
  }
}

/**
 * Binds descriptors left to right. A substitution in a target, and an
 * ambiguous target, report to the stderr bound at that point; the planner
 * admits only the shell's own stderr or `2>/dev/null` there.
 */
export async function resolveRedirections(
  planned: { readonly redirections: readonly PlannedRedirection[] },
  expansion: ShellExpansion,
): Promise<ResolvedRedirections> {
  const output: OutputDestination = { kind: "output" };
  const diagnostic: OutputDestination = { kind: "diagnostic" };
  let stdin: StdinSource | null = null;
  let stdout: OutputDestination = output;
  let stderr: OutputDestination = diagnostic;
  const files: (FileDestination | InputFile)[] = [];

  for (const redirection of planned.redirections) {
    if (redirection.kind === "duplicate") {
      const destination: OutputDestination = redirection.targetFd === 1 ? stdout : stderr;
      if (redirection.fd === 1) stdout = destination;
      else stderr = destination;
      continue;
    }
    const bound: ShellExpansion = stderr.kind === "drop" ? expansion.reporting(DROPPED) : expansion;
    // Bash opens each target before it expands the next, which shows when that runs a
    // command, assigns, or fails.
    const word = redirection.kind === "text" ? redirection.text : redirection.path;
    if (files.length > 0 && word.parts.some(hasEffect)) await openInOrder(files, expansion.fs);
    if (redirection.kind === "text") {
      const text = await expandOrFail(expandText(redirection.text, bound), false);
      stdin = { kind: "text", text: redirection.newline ? `${text}\n` : text };
      continue;
    }
    const operand: string | null = await expandOrFail(
      expandTarget(redirection.path, bound),
      redirection.kind === "write",
    );
    if (operand === null) throw new AmbiguousRedirect(redirection.spelling, stderr.kind === "drop");
    if (operand === "") {
      await openInOrder(files, expansion.fs);
      throw new RedirectionFailure(
        operand,
        Object.assign(new Error("no such file or directory"), { code: "ENOENT" }),
        stderr,
      );
    }
    const path =
      redirection.kind === "read" ? resolve(expansion, operand) : resolveName(expansion, operand);
    if (redirection.kind === "read") {
      // `/dev/stdin` is the input already bound: nothing to rebind.
      if (path === "/dev/stdin") continue;
      if (path === "/dev/null") {
        stdin = { kind: "text", text: "" };
        continue;
      }
      const input: InputFile = { kind: "input", path, operand, stderr, target: null };
      files.push(input);
      stdin = input;
      continue;
    }
    // `/dev/stdout` and `/dev/stderr` duplicate the current binding, as `>&1` and `>&2` do.
    const destination: OutputDestination =
      path === "/dev/null"
        ? { kind: "drop" }
        : path === "/dev/stdout"
          ? stdout
          : path === "/dev/stderr"
            ? stderr
            : {
                kind: "file",
                path,
                operand,
                append: redirection.append,
                stderr,
                opened: false,
                inode: undefined,
              };
    if (destination.kind === "file") files.push(destination);
    if (redirection.fd === 1) stdout = destination;
    else stderr = destination;
  }

  return { stdin, output, stdout, stderr, files };
}

/** Whether expanding the part may do more than read a variable, or yield no single target. */
function hasEffect(part: ArgumentPart): boolean {
  if (part.kind === "literal") return false;
  return part.kind !== "parameter" || !part.quoted;
}

async function openInOrder(
  files: readonly (FileDestination | InputFile)[],
  fs: BoundedFs,
): Promise<void> {
  for (const file of files) {
    if (file.kind === "input") file.target ??= openInput(fs, file);
    else if (!file.opened) {
      if (/\/\.?$/.test(file.operand)) refuseDirectory(fs, file);
      await openOutput(fs, file);
    }
  }
}

async function expandOrFail<T>(expanded: Promise<T>, fatal: boolean): Promise<T> {
  try {
    return await expanded;
  } catch (error) {
    if (error instanceof ExpansionFailure) throw new TargetExpansionFailure(error, fatal);
    throw error;
  }
}

export async function openRedirectionFiles(
  redirections: ResolvedRedirections,
  fs: BoundedFs,
  mayRead: (path: string) => boolean,
  onlyPrints: boolean,
): Promise<void> {
  // The stdout file opened last among the outputs keeps its content until the write,
  // unless the command may also read it: Bash truncates it before the read.
  let lastOutput: FileDestination | undefined;
  for (const file of redirections.files) if (file.kind === "file") lastOutput = file;
  const deferred =
    lastOutput === redirections.stdout &&
    !redirections.files.some((file) => file.kind === "input" && file.path === lastOutput.path) &&
    !mayRead(lastOutput.path)
      ? lastOutput
      : undefined;
  let passed: FileDestination | undefined;
  for (const file of redirections.files) {
    if (file.kind === "file" ? file.opened : file.target !== null) continue;
    if (file.kind === "file" && /\/\.?$/.test(file.operand)) refuseDirectory(fs, file);
    if (file.kind === "file" && file === deferred) {
      // A command that cannot open its output must not run. When all it does is
      // print, the write finds that out as well.
      if (!onlyPrints) await writeFile(fs, file, true, empty());
      passed = file;
      continue;
    }
    if (file.kind === "file") {
      await openOutput(fs, file);
      continue;
    }
    try {
      file.target = openInput(fs, file);
    } catch (error) {
      // Bash had already created the deferred file when this later input failed.
      if (passed !== undefined) await openOutput(fs, passed);
      throw error;
    }
  }
}

/** The resolved path has lost the trailing `/` or `/.`, which no output file may have. */
function refuseDirectory(fs: BoundedFs, file: FileDestination): never {
  try {
    const within = /\/\.\/*$/.test(file.operand) ? file.path : dirname(file.path);
    const parent = fs.stat(fs.realpath(within));
    if (parent === null) throw filesystemError("ENOENT", "no such file or directory", file.path);
    if (parent.type === "dir") throw filesystemError("EISDIR", "is a directory", file.path);
    throw filesystemError("ENOTDIR", "not a directory", file.path);
  } catch (error) {
    if (isFilesystemError(error)) throw new RedirectionFailure(file.operand, error, file.stderr);
    throw error;
  }
}

async function openOutput(fs: BoundedFs, file: FileDestination): Promise<void> {
  await writeFile(fs, file, file.append, empty());
  file.opened = true;
}

/** Bash opens `< file` before the command runs, whether or not it reads stdin. */
function openInput(fs: BoundedFs, file: InputFile): Stat {
  try {
    const target = fs.statTarget(file.path);
    if (target !== null) return target;
    // A missing target and a file used as a directory both stat as missing.
    fs.realpath(file.path);
    throw filesystemError("ENOENT", "no such file or directory", file.path);
  } catch (error) {
    if (isFilesystemError(error)) throw new RedirectionFailure(file.operand, error, file.stderr);
    throw error;
  }
}

/**
 * Writes a refused target's diagnostic to the stderr bound before it, as Bash
 * does. Returns the bytes when that stderr is the stage's own output.
 */
export async function reportRedirectionFailure(
  error: Error & { readonly code: string },
  label: { readonly name: string; readonly location: string },
  fs: BoundedFs,
  shellStderr: DiagnosticPort,
): Promise<Uint8Array | null> {
  const message = ENCODER.encode(`${redirectionDiagnostic(error, label)}\n`);
  const destination: OutputDestination =
    error instanceof RedirectionFailure ? error.stderr : { kind: "diagnostic" };
  if (destination.kind === "output") return message;
  if (destination.kind === "diagnostic") shellStderr.writeBytes(message);
  if (destination.kind !== "file") return null;
  try {
    destination.inode = fs.writeFileStream(destination.path, [message], {
      append: destination.append || destination.opened,
      inode: destination.inode,
    });
    destination.opened = true;
  } catch (error) {
    // Bash ignores a failed write of its own diagnostic.
    if (!isFilesystemError(error)) throw error;
  }
  return null;
}

export async function routeStageOutput(
  stdout: ByteStream,
  redirections: ResolvedRedirections,
  diagnostics: Map<OutputDestination, HeldChunk[]>,
  fs: BoundedFs,
  stderr: DiagnosticPort,
): Promise<ByteStream> {
  if (redirections.stdout.kind === "output") {
    const sideFiles = activeSideFiles(redirections);
    if (sideFiles.length === 0) return stdout;
    return outputWithSideFiles(stdout, sideFiles, diagnostics, fs);
  }

  if (redirections.stdout.kind === "diagnostic") {
    await stderr.write(stdout);
  } else if (redirections.stdout.kind === "drop") {
    await drain(stdout);
  } else {
    const file = redirections.stdout;
    const written = protectUpstream(stdout);
    // An opened file is complete when nothing more comes.
    const stream = file.opened ? await unlessEmpty(written) : written;
    if (stream !== null) await writeFile(fs, file, file.append || file.opened, stream);
    file.opened = true;
  }

  await flushSideFiles(activeSideFiles(redirections), diagnostics, fs);
  const pipelineDiagnostics = diagnosticsFor(diagnostics, redirections.output);
  releaseDiagnostics(diagnostics, pipelineDiagnostics);
  return stageOutput(empty(), pipelineDiagnostics, () => {}, false);
}

function activeSideFiles(redirections: ResolvedRedirections): FileDestination[] {
  if (redirections.stderr.kind !== "file" || redirections.stderr === redirections.stdout) return [];
  return [redirections.stderr];
}

function outputWithSideFiles(
  stdout: ByteStream,
  files: readonly FileDestination[],
  diagnostics: Map<OutputDestination, HeldChunk[]>,
  fs: BoundedFs,
): ByteStream {
  return (async function* (): ByteStream {
    try {
      for await (const chunk of stdout) yield chunk;
    } finally {
      try {
        await close(stdout);
        await flushSideFiles(files, diagnostics, fs);
      } finally {
        releaseDiagnostics(diagnostics);
      }
    }
  })();
}

async function flushSideFiles(
  files: readonly FileDestination[],
  diagnostics: Map<OutputDestination, HeldChunk[]>,
  fs: BoundedFs,
): Promise<void> {
  for (const file of files) {
    const chunks = diagnosticsFor(diagnostics, file);
    if (chunks.length === 0) continue;
    await writeFile(
      fs,
      file,
      true,
      stageOutput(empty(), chunks, () => {}, false),
    );
  }
}

async function drain(stream: ByteStream): Promise<void> {
  for await (const _chunk of stream) {
    // Pull to completion so lazy status and cleanup settle.
  }
}

export function isFilesystemError(error: unknown): error is Error & { readonly code: string } {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    error.code.startsWith("E")
  );
}

/**
 * `target` is called at the first pull, so the size read is the size at that moment.
 * With `follow`, the end is the file's current end, as a shared descriptor reads to
 * EOF: at the end it stats again, and when nothing was added it yields an empty
 * chunk, one reader's EOF, and resumes from there for the next reader.
 */
export function* readWholeFile(
  fs: BoundedFs,
  path: string,
  target: () => Stat | null = () => fs.statTarget(path),
  follow = false,
): ByteStream {
  let stat = target();
  if (stat === null || stat.type !== "file") {
    // Preserve the stable filesystem error shape from the read surface.
    yield fs.readFile(path);
    return;
  }
  let offset = 0;
  for (;;) {
    while (offset < stat.size) {
      if (fs.retained.available === 0) fs.retained.retain(1, "stdin redirect");
      const length = Math.min(
        fs.readBudget,
        Math.max(1, Math.floor(fs.retained.available / 2)),
        stat.size - offset,
      );
      const release = fs.retained.retain(length, "stdin redirect");
      try {
        yield fs.readRange(path, offset, length);
      } finally {
        release();
      }
      offset += length;
    }
    if (!follow) return;
    const current = target();
    if (current !== null && current.type === "file" && current.size > offset) {
      stat = current;
      continue;
    }
    yield new Uint8Array(0);
  }
}

/** A here-document or here-string body, reserved against the retained budget while live. */
export function* readText(fs: BoundedFs, text: string): ByteStream {
  const bytes = ENCODER.encode(text);
  const release = fs.retained.retain(bytes.length, "here-document");
  try {
    if (bytes.length > 0) yield bytes;
  } finally {
    release();
  }
}

async function writeFile(
  fs: BoundedFs,
  file: FileDestination,
  append: boolean,
  stream: ByteStream,
): Promise<void> {
  try {
    await writeStream(fs, file, append, stream);
  } catch (error) {
    if (isFilesystemError(error)) throw new RedirectionFailure(file.operand, error, file.stderr);
    throw error;
  }
}

async function writeStream(
  fs: BoundedFs,
  file: FileDestination,
  append: boolean,
  stream: ByteStream,
): Promise<void> {
  if (!isAsyncByteStream(stream)) {
    file.inode = fs.writeFileStream(file.path, stream, { append, inode: file.inode });
    return;
  }
  const chunks: Uint8Array[] = [];
  const releases: Array<() => void> = [];
  try {
    for await (const chunk of stream) {
      releases.push(fs.retained.retain(chunk.length, "async redirect"));
      chunks.push(chunk.slice());
    }
    file.inode = fs.writeFileStream(file.path, chunks, { append, inode: file.inode });
  } finally {
    for (const release of releases) release();
  }
}

function* empty(): ByteStream {
  // A redirected stage contributes no stdout to the following pipe.
}
