// One kompjutr shell per case, over a fresh SQLite filesystem seeded from a
// host directory snapshot.

import { join } from "node:path";

import { createFilesystem } from "../../packages/do/src/fs/filesystem.js";
import type { WriteEntry } from "../../packages/do/src/fs/types.js";
import { createShell } from "../../packages/do/src/shell/index.js";
import { TestDatabase } from "../helpers/db.js";

export const CASE_TIMEOUT_MS = 15_000;
const NOW = 1_700_000_000_000;

export interface SeedSymlink {
  readonly path: string;
  readonly target: string;
}

export interface CaseRun {
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
  readonly exitCode: number;
  /** The bytes of `CaseInput.outputFile` after the run, or null when it was not written. */
  readonly outputFile: Uint8Array | null;
}

export type CaseOutcome =
  | { readonly kind: "ran"; readonly run: CaseRun }
  | { readonly kind: "timeout" }
  | { readonly kind: "throws"; readonly message: string };

export interface CaseInput {
  readonly cwd: string;
  readonly files: readonly WriteEntry[];
  readonly directories?: readonly string[];
  readonly symlinks?: readonly SeedSymlink[];
  readonly source: string;
  readonly stdin?: Uint8Array;
  readonly env: Readonly<Record<string, string>>;
  /** A file, relative to `cwd`, that the case may write in place of stdout. */
  readonly outputFile?: string;
}

export async function runCase(input: CaseInput): Promise<CaseOutcome> {
  try {
    const fs = createFilesystem(new TestDatabase(), { now: () => NOW });
    fs.mkdir(input.cwd, { recursive: true });
    for (const directory of input.directories ?? []) fs.mkdir(directory, { recursive: true });
    if (input.files.length > 0) fs.writeFiles(input.files, { parents: true });
    for (const link of input.symlinks ?? []) fs.symlink(link.target, link.path);
    const shell = createShell({ fs, cwd: input.cwd, now: () => NOW });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), CASE_TIMEOUT_MS);
    });
    try {
      const run = await Promise.race([
        shell.exec(input.source, {
          env: input.env,
          ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
        }),
        timeout,
      ]);
      if (run === null) return { kind: "timeout" };
      const outputPath = input.outputFile === undefined ? null : join(input.cwd, input.outputFile);
      const written = outputPath === null ? null : fs.stat(outputPath);
      return {
        kind: "ran",
        run: {
          stdout: run.stdout,
          stderr: run.stderr,
          exitCode: run.exitCode,
          outputFile:
            outputPath !== null && written?.type === "file" ? fs.readFile(outputPath) : null,
        },
      };
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    return { kind: "throws", message: error instanceof Error ? error.message : String(error) };
  }
}

/** A one-line reason for a failing case, for the job log. */
export function describeFailure(outcome: CaseOutcome): string {
  if (outcome.kind === "timeout") return "timeout";
  if (outcome.kind === "throws") return `throws: ${outcome.message.slice(0, 120)}`;
  const stderr = new TextDecoder().decode(outcome.run.stderr);
  const line = stderr.split("\n").find((candidate) => candidate.length > 0) ?? "";
  return `exit ${outcome.run.exitCode}${line === "" ? "" : `: ${line.slice(0, 120)}`}`;
}

export function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return Buffer.from(left).equals(Buffer.from(right));
}
