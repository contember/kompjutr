// Conformance job: third-party shell and applet suites against kompjutr,
// ratcheted by baseline.json. Not part of `npm test`; see tests/CLAUDE.md.
//
//   node --experimental-transform-types --import ./bench/register.mjs \
//     tests/conformance/run.ts [--suite NAME]... [--sources DIR] [--only REGEX]
//     [--write-baseline | --baseline-out FILE] [--allow-drop] [--failures]
//
// Exit 1 when a case in the baseline fails or is no longer eligible, or when a
// suite has no eligible case. `--allow-drop` accepts that, for a host change;
// `--baseline-out FILE` writes the measured suites either way.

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
    "allow-drop": { type: "boolean" },
    failures: { type: "boolean" },
  },
});

const suites: SuiteName[] = [];
for (const name of values.suite ?? SUITES) {
  if (!isSuiteName(name)) throw new Error(`unknown suite ${name}; known: ${SUITES.join(", ")}`);
  suites.push(name);
}
const only = values.only === undefined ? null : new RegExp(values.only);
if (values["write-baseline"] && values["baseline-out"] !== undefined) {
  throw new Error("--write-baseline and --baseline-out are exclusive");
}
const baselineOut = values["write-baseline"] ? BASELINE : values["baseline-out"];
if (baselineOut !== undefined && only !== null) {
  throw new Error("writing a baseline needs whole suites; drop --only");
}

const sources = values.sources ?? join(tmpdir(), "kompjutr-conformance-sources");
mkdirSync(sources, { recursive: true });
fetchSources(sources);
for (const source of SOURCES) console.log(`${source.name} ${source.commit}`);

const filter = (id: string): boolean => only === null || only.test(id);
const baseline = readBaseline(BASELINE);
const results: SuiteResult[] = [];
let dropped = false;

for (const suite of suites) {
  const started = Date.now();
  const result =
    suite === "oils"
      ? await runOils(join(sources, "oils"), filter)
      : suite === "busybox-ash"
        ? await runBusyboxAsh(join(sources, "busybox"), filter)
        : await runBusyboxApplets(join(sources, "busybox"), filter);
  results.push(result);
  const { regressions, ineligible, gained } = compare(baseline, result, filter);
  const seconds = Math.round((Date.now() - started) / 1000);
  console.log(
    `${suite}: ${result.passed.length}/${result.eligible.length} pass (baseline ${baseline[suite]?.passed.length ?? 0}), +${gained} new, ${regressions.length} regressed, ${ineligible.length} no longer eligible, ${seconds}s`,
  );
  for (const id of regressions) console.log(`  REGRESSED ${id}: ${result.failures.get(id) ?? ""}`);
  // A baseline case the host oracles no longer agree on fails too: a broken
  // host setup must not turn the job green by making everything ineligible.
  for (const id of ineligible) console.log(`  NOT ELIGIBLE ${id}: the host oracles disagree now`);
  if (values.failures) {
    for (const [id, reason] of result.failures) console.log(`  fail ${id}: ${reason}`);
  }
  if (result.eligible.length === 0 && only === null) {
    console.log("  no eligible case: the host oracles did not run");
    dropped = true;
  }
  if (regressions.length > 0 || ineligible.length > 0) dropped = true;
  if (gained > 0 && baselineOut === undefined) {
    console.log(`  ${gained} cases pass beyond the baseline; rerun with --write-baseline`);
  }
}

if (values["write-baseline"]) {
  if (dropped && values["allow-drop"] !== true) {
    throw new Error(
      "not writing a baseline that drops cases; pass --allow-drop to accept the drop",
    );
  }
  writeBaseline(BASELINE, baseline, results);
  console.log(`wrote ${BASELINE}`);
} else if (baselineOut !== undefined) {
  // An output, not the ratchet: written even on a drop, so CI's artifact can
  // be committed for a host change. It holds only the suites that ran.
  writeBaseline(baselineOut, {}, results);
  console.log(`wrote ${baselineOut}`);
}
process.exitCode = dropped && values["allow-drop"] !== true ? 1 : 0;
