// A bare origin with a history: the pinned fixture's single commit, then generated
// commits. Content, dates and identities are fixed, so two runs serve equal objects.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { type Fixture, ORIGIN_BRANCH, prepareFixture, trackedEntries } from "../../fixtures.js";
import type { FileEdit } from "./protocol.js";
import type { SourceFile } from "./scenario.js";

const TEXT_FILE = /\.(?:c|css|go|h|html|js|jsx|md|mjs|rs|sh|toml|ts|tsx|txt|yaml|yml)$/i;
const MAX_TEXT_BYTES = 64 * 1024;
const HISTORY_COMMITS = 200;
const HISTORY_FILES = 5;
const FIRST_COMMIT_SECONDS = 1_577_836_800;
const MAIN = `refs/heads/${ORIGIN_BRANCH}`;

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  LC_ALL: "C",
};

export function git(
  dir: string,
  args: string[],
  input = "",
  environment: Record<string, string> = {},
): string {
  return execFileSync("git", args, {
    cwd: dir,
    env: { ...GIT_ENV, ...environment },
    input,
    encoding: "utf8",
    maxBuffer: 1 << 28,
  }).trim();
}

export interface Origin {
  bare: string;
  trackedFiles: number;
  /** Text files spread over the whole tree, none of them touched by the history. */
  sample: SourceFile[];
}

/** Commits made through one fast-import stream, each on top of `main`. */
export class OriginWriter {
  #commits = 0;

  constructor(private readonly bare: string) {}

  commit(batches: readonly (readonly FileEdit[])[]): void {
    const lines: string[] = [];
    batches.forEach((files, at) => {
      const message = `upstream ${this.#commits}`;
      const when = `${FIRST_COMMIT_SECONDS + ++this.#commits} +0000`;
      lines.push(`commit ${MAIN}`, `committer Bench <bench@example.com> ${when}`);
      lines.push(`data ${Buffer.byteLength(message)}`, message);
      if (at === 0) lines.push(`from ${MAIN}^0`);
      for (const { path, text } of files) {
        lines.push(`M 100644 inline ${JSON.stringify(path)}`);
        lines.push(`data ${Buffer.byteLength(text)}`, text);
      }
      lines.push("");
    });
    git(this.bare, ["fast-import", "--quiet"], `${lines.join("\n")}\n`);
  }
}

/** `count` items at even distances, so edits do not all land in one directory. */
function spread<T>(items: readonly T[], count: number): T[] {
  return Array.from({ length: count }, (_, at) => {
    const item = items[Math.floor((at * items.length) / count)];
    if (item === undefined) throw new Error("the fixture has too few text files");
    return item;
  });
}

export function prepareOrigin(
  fixture: Fixture,
  temporary: string,
  samples: number,
): Origin & { writer: OriginWriter } {
  const source = prepareFixture(fixture);
  const entries = trackedEntries(source);
  const texts: SourceFile[] = [];
  for (const { path, mode } of entries) {
    if (mode !== 0o100644 || !TEXT_FILE.test(path)) continue;
    const text = readFileSync(join(source, path), "utf8");
    if (Buffer.byteLength(text) <= MAX_TEXT_BYTES) texts.push({ path, text });
  }
  const chosen = spread(texts, samples + HISTORY_FILES);
  const sample = chosen.slice(0, samples);
  const touched = chosen.slice(samples);

  const bare = join(temporary, "origin");
  git(temporary, ["clone", "--bare", "-q", source, bare]);
  git(bare, ["config", "http.receivepack", "true"]);
  const writer = new OriginWriter(bare);
  writer.commit(
    Array.from({ length: HISTORY_COMMITS }, (_, at) =>
      touched.map(({ path, text }) => ({ path, text: `${text}\n// history ${at}\n` })),
    ),
  );
  git(bare, ["repack", "-adq", "--threads=1"]);
  return { bare, trackedFiles: entries.length, sample, writer };
}
