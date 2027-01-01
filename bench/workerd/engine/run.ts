// Every Git command of the engine inside workerd: rows, statements, time, memory,
// database size and HTTP requests. One line of JSON per measured command.

import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";
import { Miniflare, type StructuredLogsHandler } from "miniflare";

import { startGitServer } from "../../../tests/helpers/http-backend.js";
import { FIXTURES, type FixtureName } from "../../fixtures.js";
import { GC_TRACE_V8_FLAGS, GcTrace, lineBufferedRuntimeEnv } from "../gc-trace.js";
import { resetPeakRss, statusBytes, workerdCgroup, workerdPid } from "../proc-memory.js";
import { git, prepareOrigin } from "./origin.js";
import { CpuProfiler } from "./profile.js";
import { type Sources, type Step, scenario } from "./scenario.js";
import { verifyHistory } from "./verify.js";

const SIZES: Record<string, FixtureName> = { small: "express", medium: "eslint", large: "nextjs" };
const GROUP_FILES = 10;
const IGNORED_FILES = 2_000;
const TRACE_TIMEOUT_MS = 10_000;
const USAGE = `usage: bench:workerd:engine <small|medium|large> [--rounds=N] [--out=file.jsonl]
       N measured rounds, a multiple of 4, half of them cold (default 4)
       [--profile=directory]   write a CPU profile per command; its times are not comparable`;

type Post = (path: string, body: object) => Promise<object>;

interface Runtime {
  post: Post;
  evict(): Promise<void>;
  trace: GcTrace;
  pid: number;
  profiler: CpuProfiler | undefined;
}

async function call(target: unknown, method: string, args: unknown[]): Promise<unknown> {
  if (typeof target !== "object" || target === null) throw new Error(`no target for ${method}`);
  const callable: unknown = Reflect.get(target, method);
  if (typeof callable !== "function") throw new Error(`no method ${method}`);
  const result: unknown = await Reflect.apply(callable, target, args);
  return result;
}

function installedVersion(name: string): string {
  const manifest: unknown = JSON.parse(
    readFileSync(createRequire(import.meta.url).resolve(`${name}/package.json`), "utf8"),
  );
  const version =
    typeof manifest === "object" && manifest !== null ? Reflect.get(manifest, "version") : null;
  return String(version);
}

async function startRuntime(
  directory: string,
  profile: boolean,
): Promise<Runtime & { dispose(): Promise<void> }> {
  const bundle = join(directory, "worker.mjs");
  await build({
    entryPoints: [join(dirname(fileURLToPath(import.meta.url)), "worker.ts")],
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2023",
    conditions: ["workerd", "worker", "browser"],
    external: ["cloudflare:workers", "node:*"],
    outfile: bundle,
  });
  process.env.MINIFLARE_WORKERD_V8_FLAGS = GC_TRACE_V8_FLAGS.join(" ");
  const trace = new GcTrace();
  const routeLog: StructuredLogsHandler = ({ level, message }) => {
    if (trace.accept(message) || message.includes("bench eviction")) return;
    process.stderr.write(`[workerd ${level}] ${message}\n`);
  };
  const miniflare = new Miniflare({
    resourcePersistencePath: join(directory, "state"),
    ...(profile ? { inspectorPort: 0 } : {}),
    handleStructuredLogs: routeLog,
    unsafeRuntimeEnv: lineBufferedRuntimeEnv(),
    workers: [
      {
        config: {
          name: "bench",
          type: "worker",
          compatibilityDate: "2026-08-15",
          compatibilityFlags: ["nodejs_compat"],
          manifest: {
            mainModule: "worker.mjs",
            modulesRoot: directory,
            modules: { "worker.mjs": { type: "esm", contents: readFileSync(bundle, "utf8") } },
          },
          env: {
            BENCH: { type: "durable-object", workerName: "bench", exportName: "EngineBench" },
          },
          exports: { EngineBench: { type: "durable-object", storage: "sqlite" } },
        },
      },
    ],
  });
  await miniflare.ready;
  const namespace: unknown = await miniflare.getDurableObjectNamespace("BENCH");
  let stub = await call(namespace, "getByName", ["engine"]);
  const profiler = profile
    ? await CpuProfiler.connect(await miniflare.getInspectorURL(), "bench")
    : undefined;
  const post: Post = async (path, body) => {
    const init = { method: "POST", body: JSON.stringify(body) };
    const response = await call(stub, "fetch", [`http://bench${path}`, init]);
    const payload = await call(response, "json", []);
    if (typeof payload !== "object" || payload === null) throw new Error("empty response");
    if (Reflect.get(response ?? {}, "ok") !== true) {
      throw new Error(`${JSON.stringify(body).slice(0, 200)}: ${Reflect.get(payload, "error")}`);
    }
    return payload;
  };
  return {
    post,
    trace,
    pid: workerdPid(),
    async evict() {
      // The abort breaks this request and the stub; the next stub starts a new instance.
      await post("/evict", {}).catch(() => undefined);
      stub = await call(namespace, "getByName", ["engine"]);
    },
    profiler,
    dispose: async () => {
      profiler?.close();
      await miniflare.dispose();
    },
  };
}

const [size = "", ...flags] = process.argv.slice(2);
const fixtureName = SIZES[size];
const flag = (name: string): string | undefined =>
  flags.find((entry) => entry.startsWith(`--${name}=`))?.slice(name.length + 3);
const rounds = Number(flag("rounds") ?? 4);
if (fixtureName === undefined || !Number.isSafeInteger(rounds) || rounds < 4 || rounds % 4 !== 0) {
  throw new Error(USAGE);
}
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const out = flag("out") ?? join(root, "bench", "results", `engine-${size}.jsonl`);
const profiles = flag("profile");
if (profiles !== undefined) mkdirSync(profiles, { recursive: true });
const temporary = mkdtempSync(join(tmpdir(), "kompjutr-engine-"));
let close: (() => Promise<void>) | undefined;
let dispose: (() => Promise<void>) | undefined;

try {
  const origin = prepareOrigin(FIXTURES[fixtureName], temporary, 3 * GROUP_FILES);
  const server = await startGitServer(origin.bare);
  close = server.close;
  const runtime = await startRuntime(temporary, profiles !== undefined);
  dispose = runtime.dispose;
  const { post, trace, pid, profiler } = runtime;

  mkdirSync(dirname(out), { recursive: true });
  const revision = (args: string[]): string =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const header = {
    size,
    fixture: fixtureName,
    trackedFiles: origin.trackedFiles,
    rounds,
    commit: revision(["rev-parse", "HEAD"]),
    packagesChanged: revision(["status", "--porcelain", "--", "packages"]) !== "",
    workerd: installedVersion("workerd"),
    profiled: profiles !== undefined,
    memoryMaxBytes: workerdCgroup(pid).memoryMaxBytes,
    allowedCpus: /Cpus_allowed_list:\s*(\S+)/.exec(readFileSync("/proc/self/status", "utf8"))?.[1],
    startedAt: new Date().toISOString(),
  };
  writeFileSync(out, `${JSON.stringify({ header })}\n`);

  // Interleaved groups, so each is spread over the whole tree.
  const group = (offset: number) => origin.sample.filter((_, at) => at % 3 === offset);
  const sources: Sources = {
    url: server.url,
    work: group(0),
    incoming: group(1),
    topic: group(2),
    rounds,
    ignoredFiles: IGNORED_FILES,
  };
  const mains = [git(origin.bare, ["rev-parse", "refs/heads/main"])];
  let nowMs = 1_580_000_000_000;
  let markers = 0;
  const collect = async (): Promise<void> => {
    await post("/gc", {});
    await trace.waitForMarker(++markers, TRACE_TIMEOUT_MS);
  };
  const measure = async (step: Step, id: string): Promise<void> => {
    if (step.cold === true) await runtime.evict();
    // One collection does not release everything unmeasured work and an eviction leave.
    await collect();
    await collect();
    const baselineRss = statusBytes(pid, "VmRSS");
    resetPeakRss(pid);
    const requests = server.requests.length;
    await profiler?.start();
    const started = performance.now();
    const result = await post("/step", { operation: step.operation, nowMs });
    const wallMs = performance.now() - started;
    const peakRss = statusBytes(pid, "VmHWM");
    if (profiles !== undefined) {
      const state = step.cold === true ? "cold" : "warm";
      const name = `${state}-${step.round ?? 0}-${id.replace(/[^a-z0-9]+/gi, "-")}`;
      await profiler?.stop(join(profiles, `${name}.cpuprofile`));
    }
    await collect();
    const v8 = trace.attributeBetweenMarkers(markers - 1, markers, { allowForcedOnly: true });
    const line = {
      id,
      cold: step.cold === true,
      round: step.round ?? null,
      wallMs: Math.round(wallMs * 10) / 10,
      ...result,
      requests: server.requests.length - requests,
      v8BaselineBytes: v8.baseline.usedBytes + v8.baseline.externalBytes,
      v8PeakBytes: v8.peakUsedPlusExternalBytes,
      addedPeakRssBytes: Math.max(0, peakRss - baselineRss),
    };
    // Saved after every command, so a failure loses nothing that was measured.
    appendFileSync(out, `${JSON.stringify(line)}\n`);
    process.stdout.write(
      `${step.cold === true ? "cold" : "warm"} ${id.padEnd(28)} ${wallMs.toFixed(1).padStart(9)} ms\n`,
    );
  };
  for (const step of scenario(sources)) {
    nowMs += 1_000;
    if (step.upstream !== undefined) {
      origin.writer.commit([step.upstream]);
      mains.push(git(origin.bare, ["rev-parse", "refs/heads/main"]));
    }
    if (step.id === undefined) await post("/step", { operation: step.operation, nowMs });
    else await measure(step, step.id);
  }

  const history = verifyHistory(origin.bare, temporary, sources, mains);
  const verified = await post("/verify", {});
  const expected = {
    head: history.work,
    main: mains.at(-1),
    tree: history.workTree,
    worktreeTree: history.workTree,
    trackedFiles: origin.trackedFiles,
    changes: 0,
  };
  appendFileSync(out, `${JSON.stringify({ verified, expected })}\n`);
  for (const [key, value] of Object.entries(expected)) {
    const actual: unknown = Reflect.get(verified, key);
    if (actual !== value) throw new Error(`${key} is ${String(actual)}, native Git has ${value}`);
  }
  process.stdout.write(`verified against native Git; ${out}\n`);
} finally {
  await dispose?.();
  await close?.();
  rmSync(temporary, { recursive: true, force: true });
}
