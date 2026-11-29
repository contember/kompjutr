// BusyBox `testsuite/<applet>.tests`. `busybox-testing.sh` replaces the suite's
// `testing.sh`: a recording pass under BusyBox ash with BusyBox applets first on
// PATH, and a second pass under bash with the host GNU/uutils tools. A case is
// eligible when both hosts pass it, which filters out BusyBox-only behaviour;
// kompjutr replays it over the recorded working directory and must print the
// expected stdout. Only stdout is compared, as BusyBox's own harness does.

import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { WriteEntry } from "../../packages/do/src/fs/types.js";
import type { SuiteResult } from "./baseline.js";
import { busyboxPath } from "./busybox-ash.js";
import {
  type CaseInput,
  type CaseRun,
  describeFailure,
  runCase,
  type SeedSymlink,
  sameBytes,
} from "./shell.js";

/** The applets an agent uses, plus neighbours kompjutr lacks so their arrival counts. */
export const APPLETS = [
  "awk",
  "cat",
  "cmp",
  "comm",
  "cp",
  "cut",
  "diff",
  "expand",
  "find",
  "fold",
  "grep",
  "gunzip",
  "head",
  "hexdump",
  "join",
  "ls",
  "md5sum",
  "nl",
  "od",
  "patch",
  "printf",
  "readlink",
  "realpath",
  "rev",
  "sed",
  "seq",
  "sha1sum",
  "sha256sum",
  "sha512sum",
  "sort",
  "tail",
  "tar",
  "test",
  "tr",
  "tree",
  "tsort",
  "uniq",
  "unexpand",
  "xargs",
  "xxd",
];

const FILE_TIMEOUT_MS = 120_000;
const SHIM = join(dirname(fileURLToPath(import.meta.url)), "busybox-testing.sh");
const ENV_BASE = { LC_ALL: "C", TZ: "UTC", HOME: "/root", PATH: "/usr/bin:/bin" };

export async function runBusyboxApplets(
  root: string,
  filter: (id: string) => boolean,
): Promise<SuiteResult> {
  const scratch = mkdtempSync(join(tmpdir(), "kompjutr-applets-"));
  try {
    const out = join(scratch, "out");
    const links = join(scratch, "links");
    mkdirSync(join(out, "blobs"), { recursive: true });
    mkdirSync(join(out, "cases"), { recursive: true });
    mkdirSync(links);
    const busybox = busyboxPath();
    const list = spawnSync(busybox, ["--list"], { encoding: "utf8" });
    if (list.status !== 0) throw new Error(`${busybox} --list failed`);
    for (const applet of list.stdout.split("\n").filter((name) => name !== "")) {
      symlinkSync(busybox, join(links, applet));
    }
    const suite = join(root, "testsuite");
    const applets = APPLETS.filter((applet) => existsSync(join(suite, `${applet}.tests`)));
    hostPass(suite, join(scratch, "work-busybox"), out, applets, "busybox", links);
    hostPass(suite, join(scratch, "work-gnu"), out, applets, "gnu", links);

    const busyboxPasses = passesOf(join(out, "host-busybox.tsv"));
    const gnuPasses = passesOf(join(out, "host-gnu.tsv"));
    const eligible: string[] = [];
    const passed: string[] = [];
    const failures = new Map<string, string>();
    for (const id of readdirSync(join(out, "cases")).sort(byCaseId)) {
      if (!filter(id) || !busyboxPasses.has(id) || !gnuPasses.has(id)) continue;
      eligible.push(id);
      const recorded = join(out, "cases", id);
      const expected = readFileSync(join(recorded, "expected"));
      const outcome = await runCase(replayInput(out, recorded));
      if (outcome.kind === "ran" && sameBytes(produced(outcome.run), expected)) passed.push(id);
      else
        failures.set(
          id,
          outcome.kind === "ran"
            ? `stdout differs, ${describeFailure(outcome)}`
            : describeFailure(outcome),
        );
    }
    return { suite: "busybox-applets", eligible, passed, failures };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function hostPass(
  suite: string,
  work: string,
  out: string,
  applets: readonly string[],
  kind: "busybox" | "gnu",
  links: string,
): void {
  for (const applet of applets) {
    const directory = join(work, applet);
    cpSync(suite, directory, { recursive: true });
    cpSync(SHIM, join(directory, "testing.sh"));
    const env: Record<string, string> = {
      ...ENV_BASE,
      PATH: kind === "busybox" ? `${links}:/usr/bin:/bin` : "/usr/bin:/bin",
      OUT: out,
      HOSTKIND: kind,
      RECORD: kind === "busybox" ? "1" : "0",
      CASE_PREFIX: applet,
    };
    const shell = kind === "busybox" ? [busyboxPath(), "sh"] : ["bash"];
    const [command, ...prefix] = shell;
    if (command === undefined) throw new Error("no host shell");
    const run = spawnSync(command, [...prefix, `./${applet}.tests`], {
      cwd: directory,
      env,
      input: "",
      stdio: ["pipe", "ignore", "ignore"],
      timeout: FILE_TIMEOUT_MS,
    });
    // A failing case only shows in the TSV; a host that did not run, or a file
    // cut off by the timeout, would silently lose cases.
    if (run.error !== undefined || run.status === null) {
      throw new Error(
        `${kind} host: ${applet}.tests did not finish: ${run.error?.message ?? run.signal}`,
      );
    }
  }
}

/**
 * What the host compared. testing.sh runs `( COMMAND ) > actual`, and a case
 * may name `actual` as its own output file (`uniq - actual`), so a run that
 * printed nothing is judged by the file it wrote.
 */
function produced(run: CaseRun): Uint8Array {
  return run.stdout.length === 0 && run.outputFile !== null ? run.outputFile : run.stdout;
}

function replayInput(out: string, recorded: string): CaseInput {
  const cwd = readFileSync(join(recorded, "cwd"), "utf8");
  const hashes = new Map<string, string>();
  for (const line of readFileSync(join(recorded, "hashes"), "utf8").split("\n")) {
    const match = /^([0-9a-f]{40}) {2}\.\/(.*)$/.exec(line);
    if (match?.[1] !== undefined && match[2] !== undefined) hashes.set(match[2], match[1]);
  }
  const files: WriteEntry[] = [];
  const directories: string[] = [];
  const symlinks: SeedSymlink[] = [];
  for (const line of readFileSync(join(recorded, "manifest"), "utf8").split("\n")) {
    const [type, path, target, mode] = line.split("\t");
    if (type === undefined || path === undefined || path === "") continue;
    const absolute = join(cwd, path);
    if (type === "d") directories.push(absolute);
    else if (type === "l" && target !== undefined) symlinks.push({ path: absolute, target });
    else if (type === "f") {
      const hash = hashes.get(path);
      if (hash === undefined) continue;
      files.push({
        path: absolute,
        bytes: readFileSync(join(out, "blobs", hash)),
        mode: Number.parseInt(mode ?? "644", 8),
      });
    }
  }
  const env: Record<string, string> = { ...ENV_BASE };
  for (const name of readdirSync(join(recorded, "env")))
    env[name] = readFileSync(join(recorded, "env", name), "utf8");
  return {
    cwd,
    files,
    directories,
    symlinks,
    // kompjutr has no `busybox` multiplexer; `busybox NAME` means the applet itself.
    source: readFileSync(join(recorded, "cmd"), "utf8").replace(/\bbusybox\s+(?=[a-z])/g, ""),
    stdin: readFileSync(join(recorded, "stdin")),
    env,
    outputFile: "actual",
  };
}

function passesOf(path: string): Set<string> {
  const passes = new Set<string>();
  if (!existsSync(path)) return passes;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const [id, result] = line.split("\t");
    if (id !== undefined && result === "PASS") passes.add(id);
  }
  return passes;
}

function byCaseId(left: string, right: string): number {
  const [leftApplet = "", leftNumber = "0"] = splitId(left);
  const [rightApplet = "", rightNumber = "0"] = splitId(right);
  if (leftApplet !== rightApplet) return leftApplet < rightApplet ? -1 : 1;
  return Number(leftNumber) - Number(rightNumber);
}

function splitId(id: string): [string, string] {
  const dot = id.lastIndexOf(".");
  return [id.slice(0, dot), id.slice(dot + 1)];
}
