import { spawn } from "node:child_process";
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
const vitest = join(root, "node_modules", "vitest", "vitest.mjs");
const rootExcludes = [
  "--exclude=tests/fs/**",
  "--exclude=tests/shell/**",
  "--exclude=tests/e2e/**",
  "--exclude=tests/differential/**",
  "--exclude=tests/pack.test.ts",
  "--exclude=tests/protocol.test.ts",
];
// Measured seconds per slice, as in `weight` below. The root shards take 6 to
// 205, because vitest splits files by hash and not by cost.
const rootShardWeights = [127, 81, 63, 32, 71, 118, 177, 44, 83, 59, 50, 70, 21, 205, 79, 6];
const rootShardCount = rootShardWeights.length;
const differentialFiles = [
  { name: "regressions-sparse-checkout", weight: 143 },
  { name: "random", weight: 109 },
  { name: "regressions-pathspec-folder", weight: 45 },
];
const packSlices = [
  "full-object pack stream|delta|real git packs",
  "synthetic pack ingest",
  "pack fallback preservation",
  "pack deferred resolution",
  "pack publication and deletion",
];
const packSliceWeights = [7, 15, 19, 15, 7];

// `weight` is measured seconds: it orders the lanes and splits `--job`. The values
// are means of two CI runs on `main` (50784525172, 50796923728); each run prints
// its own, so take them from there when the jobs drift apart.
// Longest-first keeps the tail from landing after every lane has drained.
const slices = [
  ...rootShardWeights.map((weight, index) => ({
    name: `root ${index + 1}/${rootShardCount}`,
    // threads pool: the forks pool trips vitest's fixed 60 s onTaskUpdate RPC
    // timeout after long store batches even when every test passes.
    args: [...rootExcludes, "--pool=threads", `--shard=${index + 1}/${rootShardCount}`],
    weight,
  })),
  {
    name: "protocol",
    args: ["tests/protocol.test.ts"],
    workers: 1,
    weight: 6,
  },
  ...packSlices.map((pattern, index) => ({
    name: `pack ${index + 1}/${packSlices.length}`,
    args: ["tests/pack.test.ts", `--testNamePattern=^(${pattern})`],
    weight: packSliceWeights[index],
  })),
  { name: "filesystem", args: ["tests/fs"], weight: 30 },
  { name: "shell", args: ["tests/shell"], weight: 65 },
  { name: "end-to-end", args: ["tests/e2e"], weight: 166 },
  // Split by file: as one slice it outlasted every other slice of its job together,
  // and a slow runner hit the job's 10-minute limit.
  ...differentialFiles.map(({ name, weight }) => ({
    name: `differential ${name}`,
    args: [`tests/differential/${name}.test.ts`],
    weight,
  })),
  {
    name: "differential rest",
    args: [
      "tests/differential",
      ...differentialFiles.map(({ name }) => `--exclude=tests/differential/${name}.test.ts`),
    ],
    weight: 170,
  },
];

const workersFor = (slice) => slice.workers ?? 2;

// Each lane spends `workersFor` cores, so the cap is core-budgeted rather than
// slice-counted. TEST_FULL_LANES overrides it on a busy or a bigger machine.
const laneCap = Math.max(
  1,
  Number(process.env.TEST_FULL_LANES) || Math.floor(availableParallelism() / 2),
);

function run(slice) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [vitest, "run", `--maxWorkers=${workersFor(slice)}`, ...slice.args],
      { cwd: root, stdio: ["ignore", "pipe", "pipe"] },
    );
    // Buffered, not inherited: concurrent lanes would interleave line by line.
    const chunks = [];
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.stderr.on("data", (chunk) => chunks.push(chunk));
    child.on("error", reject);
    child.on("close", (status, signal) => {
      const seconds = (Date.now() - started) / 1000;
      process.stdout.write(`\n=== ${slice.name} (${seconds.toFixed(1)}s) ===\n`);
      process.stdout.write(Buffer.concat(chunks).toString());
      resolve({
        name: slice.name,
        seconds,
        failure:
          status === 0
            ? null
            : `${slice.name} failed with ${signal === null ? `exit code ${status}` : `signal ${signal}`}`,
      });
    });
  });
}

// `--job=<i>/<n>` runs the i-th of n weight-balanced partitions, so CI can
// spread the suite over parallel jobs; together the n jobs run every slice.
function selectJob(argv) {
  const flag = argv.find((arg) => arg.startsWith("--job="));
  if (argv.some((arg) => arg !== flag)) throw new Error(`Usage: test-full.mjs [--job=<i>/<n>]`);
  if (flag === undefined) return slices;
  const match = /^--job=([1-9][0-9]*)\/([1-9][0-9]*)$/.exec(flag);
  const index = Number(match?.[1]);
  const count = Number(match?.[2]);
  if (match === null || index > count || count > slices.length) {
    throw new Error(`${flag} must be <i>/<n> with 1 <= i <= n <= ${slices.length}`);
  }
  // Longest-processing-time first: each slice goes to the lightest job so far.
  const loads = Array.from({ length: count }, () => ({ weight: 0, slices: [] }));
  for (const slice of [...slices].sort((left, right) => right.weight - left.weight)) {
    const lightest = loads.reduce((min, load) => (load.weight < min.weight ? load : min));
    lightest.weight += slice.weight;
    lightest.slices.push(slice);
  }
  return loads[index - 1].slices;
}

const selected = selectJob(process.argv.slice(2));
process.stdout.write(`slices: ${selected.map((slice) => slice.name).join(", ")}\n`);
const queue = [...selected].sort((left, right) => right.weight - left.weight);
const results = [];
const started = Date.now();

async function lane() {
  for (let slice = queue.shift(); slice !== undefined; slice = queue.shift()) {
    results.push(await run(slice));
  }
}

await Promise.all(Array.from({ length: Math.min(laneCap, selected.length) }, lane));

const wall = (Date.now() - started) / 1000;
const serial = results.reduce((total, result) => total + result.seconds, 0);
process.stdout.write(
  `\n=== full suite: ${wall.toFixed(1)}s wall, ${serial.toFixed(1)}s serial, ${laneCap} lanes ===\n`,
);
for (const result of [...results].sort((left, right) => right.seconds - left.seconds).slice(0, 5)) {
  process.stdout.write(`  ${result.seconds.toFixed(1).padStart(7)}s  ${result.name}\n`);
}

const failures = results.filter((result) => result.failure !== null);
if (failures.length > 0) {
  // Every lane runs to completion first: one report beats bisecting a fail-fast.
  throw new Error(failures.map((result) => result.failure).join("\n"));
}
