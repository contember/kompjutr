// Conformance job: third-party shell and applet suites against kompjutr,
// ratcheted by baseline.json. Not part of `npm test`; see tests/CLAUDE.md.
//
//   node --experimental-transform-types --import ./bench/register.mjs \
//     tests/conformance/run.ts [--suite NAME]... [--sources DIR] [--only REGEX]
//     [--write-baseline | --baseline-out FILE] [--failures]
//
// Exit 1 when a case in the baseline fails now.

import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import {
  compare,
  isSuiteName,
  readBaseline,
  SUITES,
  type SuiteName,
  type SuiteResult,
  writeBaseline,
} from "./baseline.js";
import { runBusyboxApplets } from "./busybox-applets.js";
import { runBusyboxAsh } from "./busybox-ash.js";
import { runOils } from "./oils.js";
import { fetchSources, SOURCES } from "./sources.js";

const BASELINE = join(dirname(fileURLToPath(import.meta.url)), "baseline.json");

const { values } = parseArgs({
  options: {
    suite: { type: "string", multiple: true },
    sources: { type: "string" },
    only: { type: "string" },
    "write-baseline": { type: "boolean" },
    "baseline-out": { type: "string" },
    failures: { type: "boolean" },
  },
});

const suites: SuiteName[] = [];
for (const name of values.suite ?? SUITES) {
  if (!isSuiteName(name)) throw new Error(`unknown suite ${name}; known: ${SUITES.join(", ")}`);
  suites.push(name);
}
const sources = values.sources ?? join(tmpdir(), "kompjutr-conformance-sources");
mkdirSync(sources, { recursive: true });
fetchSources(sources);
for (const source of SOURCES) console.log(`${source.name} ${source.commit}`);

const only = values.only === undefined ? null : new RegExp(values.only);
const filter = (id: string): boolean => only === null || only.test(id);
const baseline = readBaseline(BASELINE);
const results: SuiteResult[] = [];
let failed = false;

for (const suite of suites) {
  const started = Date.now();
  const result =
    suite === "oils"
      ? await runOils(join(sources, "oils"), filter)
      : suite === "busybox-ash"
        ? await runBusyboxAsh(join(sources, "busybox"), filter)
        : await runBusyboxApplets(join(sources, "busybox"), filter);
  results.push(result);
  const { regressions, ineligible, gained } = compare(baseline, result);
  const seconds = Math.round((Date.now() - started) / 1000);
  console.log(
    `${suite}: ${result.passed.length}/${result.eligible.length} pass (baseline ${baseline[suite]?.passed.length ?? 0}), +${gained} new, ${regressions.length} regressed, ${seconds}s`,
  );
  for (const id of regressions) console.log(`  REGRESSED ${id}: ${result.failures.get(id) ?? ""}`);
  for (const id of ineligible) console.log(`  no longer eligible (host oracles changed): ${id}`);
  if (values.failures)
    for (const [id, reason] of result.failures) console.log(`  fail ${id}: ${reason}`);
  if (regressions.length > 0 && only === null) failed = true;
  if (gained > 0 && values["write-baseline"] !== true) {
    console.log(
      `  ${gained} cases now pass beyond the baseline; rerun with --write-baseline to ratchet`,
    );
  }
}

const baselineOut = values["write-baseline"] ? BASELINE : values["baseline-out"];
if (baselineOut !== undefined) {
  if (only !== null) throw new Error("writing a baseline needs the whole suite; drop --only");
  writeBaseline(baselineOut, baseline, results);
  console.log(`wrote ${baselineOut}`);
}
process.exitCode = failed ? 1 : 0;
