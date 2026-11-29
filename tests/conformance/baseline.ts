// The ratchet. `baseline.json` lists, per suite, the case ids kompjutr passed
// when it was last written. A run fails when one of them fails now or is no
// longer eligible; a run that passes more cases asks for the file to be
// rewritten with `--write-baseline`.

import { existsSync, readFileSync, writeFileSync } from "node:fs";

export const SUITES = ["busybox-applets", "busybox-ash", "oils"] as const;
export type SuiteName = (typeof SUITES)[number];

export interface SuiteResult {
  readonly suite: SuiteName;
  /** Cases the suite counts: those its host oracles agree on. */
  readonly eligible: readonly string[];
  readonly passed: readonly string[];
  readonly failures: ReadonlyMap<string, string>;
}

interface BaselineEntry {
  readonly eligible: number;
  readonly passed: readonly string[];
}

type Baseline = Partial<Record<SuiteName, BaselineEntry>>;

export function isSuiteName(value: string): value is SuiteName {
  return SUITES.some((suite) => suite === value);
}

export function readBaseline(path: string): Baseline {
  if (!existsSync(path)) return {};
  const text = readFileSync(path, "utf8");
  const parsed: unknown = JSON.parse(text);
  const baseline: Baseline = {};
  if (typeof parsed !== "object" || parsed === null) throw new Error(`${path}: not an object`);
  for (const suite of SUITES) {
    const entry: unknown = Reflect.get(parsed, suite);
    if (entry === undefined) continue;
    const eligible: unknown =
      typeof entry === "object" && entry !== null ? Reflect.get(entry, "eligible") : undefined;
    const passed: unknown =
      typeof entry === "object" && entry !== null ? Reflect.get(entry, "passed") : undefined;
    if (
      typeof eligible !== "number" ||
      !Array.isArray(passed) ||
      !passed.every((id) => typeof id === "string")
    ) {
      throw new Error(`${path}: malformed entry for ${suite}`);
    }
    baseline[suite] = { eligible, passed };
  }
  return baseline;
}

export function writeBaseline(
  path: string,
  baseline: Baseline,
  results: readonly SuiteResult[],
): void {
  const next: Baseline = { ...baseline };
  for (const result of results) {
    next[result.suite] = { eligible: result.eligible.length, passed: [...result.passed].sort() };
  }
  const ordered: Record<string, BaselineEntry> = {};
  for (const suite of SUITES) {
    const entry = next[suite];
    if (entry !== undefined) ordered[suite] = entry;
  }
  writeFileSync(path, `${JSON.stringify(ordered, null, 1)}\n`);
}

export interface Comparison {
  readonly regressions: readonly string[];
  readonly ineligible: readonly string[];
  readonly gained: number;
}

export function compare(
  baseline: Baseline,
  result: SuiteResult,
  filter: (id: string) => boolean,
): Comparison {
  const previous = new Set((baseline[result.suite]?.passed ?? []).filter(filter));
  const eligible = new Set(result.eligible);
  const passed = new Set(result.passed);
  const regressions: string[] = [];
  const ineligible: string[] = [];
  for (const id of previous) {
    if (!eligible.has(id)) ineligible.push(id);
    else if (!passed.has(id)) regressions.push(id);
  }
  let gained = 0;
  for (const id of passed) if (!previous.has(id)) gained++;
  return { regressions: regressions.sort(), ineligible: ineligible.sort(), gained };
}
