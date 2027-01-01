// report.ts <run.jsonl>             one table of medians
// report.ts <before.jsonl> <after.jsonl>   the same commands side by side

import { readFileSync } from "node:fs";

const FIELDS = [
  "wallMs",
  "rowsRead",
  "rowsWritten",
  "statements",
  "requests",
  "calls",
  "v8BaselineBytes",
  "v8PeakBytes",
  "addedPeakRssBytes",
  "databaseBytes",
] as const;
type Field = (typeof FIELDS)[number];
type Medians = Record<Field, number>;

const MIB = 1024 * 1024;
/** Two runs that differ in any of these do not measure the same thing. */
const SAME = ["size", "fixture", "trackedFiles", "rounds", "workerd", "profiled", "memoryMaxBytes"];

function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle] ?? 0;
  return sorted.length % 2 === 1 ? upper : ((sorted[middle - 1] ?? 0) + upper) / 2;
}

function load(file: string): { header: object; rows: Map<string, Medians> } {
  const samples = new Map<string, Record<Field, number[]>>();
  let header: object | undefined;
  let verified = false;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line === "") continue;
    const record: unknown = JSON.parse(line);
    if (typeof record !== "object" || record === null) throw new Error(`${file}: invalid line`);
    if ("header" in record && typeof record.header === "object" && record.header !== null) {
      header = record.header;
    }
    // run.ts writes this line last, once native Git agreed or just before it fails.
    if ("verified" in record && "expected" in record) {
      const { verified: actual, expected } = record;
      if (typeof actual === "object" && typeof expected === "object" && expected !== null) {
        verified = Object.entries(expected).every(
          ([key, value]) => Reflect.get(actual ?? {}, key) === value,
        );
      }
    }
    if (!("id" in record)) continue;
    const key = `${String(record.id)} | ${Reflect.get(record, "cold") === true ? "cold" : "warm"}`;
    const entry = samples.get(key) ?? {
      wallMs: [],
      rowsRead: [],
      rowsWritten: [],
      statements: [],
      requests: [],
      calls: [],
      v8BaselineBytes: [],
      v8PeakBytes: [],
      addedPeakRssBytes: [],
      databaseBytes: [],
    };
    for (const field of FIELDS) entry[field].push(Number(Reflect.get(record, field)));
    samples.set(key, entry);
  }
  if (header === undefined) throw new Error(`${file} has no header`);
  if (!verified) throw new Error(`${file} did not finish or native Git disagreed`);
  const rows = new Map<string, Medians>();
  for (const [key, entry] of samples) {
    rows.set(key, {
      wallMs: median(entry.wallMs),
      rowsRead: median(entry.rowsRead),
      rowsWritten: median(entry.rowsWritten),
      statements: median(entry.statements),
      requests: median(entry.requests),
      calls: median(entry.calls),
      v8BaselineBytes: median(entry.v8BaselineBytes),
      // A peak is the highest one seen, not the middle one.
      v8PeakBytes: Math.max(...entry.v8PeakBytes),
      addedPeakRssBytes: Math.max(...entry.addedPeakRssBytes),
      databaseBytes: median(entry.databaseBytes),
    });
  }
  return { header, rows };
}

function number(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

function cells(row: Medians): string[] {
  return [
    row.wallMs < 100 ? row.wallMs.toFixed(1) : number(row.wallMs),
    number(row.rowsRead),
    number(row.rowsWritten),
    number(row.statements),
    number(row.requests),
    number(row.calls),
    (row.v8BaselineBytes / MIB).toFixed(0),
    (row.v8PeakBytes / MIB).toFixed(0),
    (row.addedPeakRssBytes / MIB).toFixed(0),
    (row.databaseBytes / MIB).toFixed(1),
  ];
}

const [first, second] = process.argv.slice(2);
if (first === undefined) throw new Error("usage: report.ts <run.jsonl> [<after.jsonl>]");
const before = load(first);
const after = second === undefined ? undefined : load(second);
for (const key of after === undefined ? [] : SAME) {
  const [left, right] = [before, after].map((run) => Reflect.get(run?.header ?? {}, key));
  if (left !== right) throw new Error(`runs differ in ${key}: ${left} and ${right}`);
}
if (after !== undefined && [...before.rows.keys()].join() !== [...after.rows.keys()].join()) {
  throw new Error("runs measured different commands");
}
const heads = [
  "ms",
  "rows read",
  "rows written",
  "SQL",
  "HTTP",
  "calls",
  "V8 before MiB",
  "V8 peak MiB",
  "added RSS MiB",
  "DB MiB",
];
const lines = [`<!-- ${JSON.stringify(before.header)} -->`];
if (after !== undefined) lines.push(`<!-- ${JSON.stringify(after.header)} -->`);
lines.push(`| Command | State | ${heads.join(" | ")} |`);
lines.push(`| --- | --- |${heads.map(() => " ---: |").join("")}`);
for (const [key, row] of before.rows) {
  const old = cells(row);
  const next = after?.rows.get(key);
  const changed = next === undefined ? undefined : cells(next);
  const shown = old.map((cell, at) => {
    const other = changed?.[at];
    return other === undefined || other === cell ? cell : `${cell} → ${other}`;
  });
  lines.push(`| ${key} | ${shown.join(" | ")} |`);
}
process.stdout.write(`${lines.join("\n")}\n`);
