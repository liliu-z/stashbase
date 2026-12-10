// Compares runs by label. Each numeric metric shows its median across runs and
// the min–max range; "unstable" marks a coefficient of variation above 10%.
// Records with a `case` field are compared per case.
//
// With two labels, a verdict applies the regression rule to timings and memory
// (metrics ending in `Ms` or `Mb`, where lower is better): a regression when
// the second label's median is more than 20% worse and the two ranges do not
// overlap; an improvement the other way round; otherwise no measurable change.
// A verdict needs at least two runs per label; unstable metrics get none:
// re-run them.
//
//   node scripts/profiling/compare.mjs <scenario> [--labels before,after]

import fs from "node:fs";
import path from "node:path";

import { parseArguments, profilingDirectory } from "./harness.mjs";

const [scenario, ...rest] = process.argv.slice(2);
if (!scenario) throw new Error("Usage: compare.mjs <scenario> [--labels before,after]");
const options = parseArguments(rest, { labels: "" });

const resultsFile = path.join(profilingDirectory(scenario), "results.jsonl");
if (!fs.existsSync(resultsFile)) throw new Error(`No results yet: ${resultsFile}`);
const results = fs.readFileSync(resultsFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));

function numericMetrics(value, prefix = "", metrics = {}) {
  for (const [key, entry] of Object.entries(value)) {
    if (key === "run") continue;
    const name = prefix ? `${prefix}.${key}` : key;
    if (typeof entry === "number") metrics[name] = entry;
    else if (typeof entry === "boolean") metrics[name] = Number(entry);
    else if (entry && typeof entry === "object" && !Array.isArray(entry)) numericMetrics(entry, name, metrics);
  }
  return metrics;
}
const metricsOf = (result) => numericMetrics(result, typeof result.case === "string" ? result.case : "");

const labels = options.labels ? options.labels.split(",") : [...new Set(results.map((result) => result.label))];
const byLabel = new Map(labels.map((label) => [label, results.filter((result) => result.label === label).map(metricsOf)]));
const metricNames = [...new Set([...byLabel.values()].flat().flatMap((metrics) => Object.keys(metrics)))];

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const unstable = (values) => {
  if (values.length < 2) return false;
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  if (mean === 0) return false;
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance) / Math.abs(mean) > 0.1;
};
const format = (value) => String(Math.round(value * 100) / 100);
const summary = (values) => {
  if (values.length === 0) return "—";
  const low = Math.min(...values);
  const high = Math.max(...values);
  const text = low === high ? format(low) : `${format(median(values))} (${format(low)}–${format(high)})`;
  return unstable(values) ? `${text} unstable` : text;
};

function verdict(name, before, after) {
  if (!/(?:Ms|Mb)$/u.test(name) || before.length === 0 || after.length === 0) return "";
  if (before.length < 2 || after.length < 2) return "too few runs";
  if (unstable(before) || unstable(after)) return "unstable";
  const [was, now] = [median(before), median(after)];
  if (now > was * 1.2 && Math.min(...after) > Math.max(...before)) return "regression";
  if (now < was * 0.8 && Math.max(...after) < Math.min(...before)) return "improvement";
  return "no measurable change";
}

const valuesOf = (label, name) => byLabel.get(label).map((metrics) => metrics[name]).filter((value) => value !== undefined);
const compareTwo = labels.length === 2;
const rows = [
  ["", ...labels.map((label) => `${label} (${byLabel.get(label).length})`), ...(compareTwo ? ["verdict"] : [])],
  [
    "revision",
    ...labels.map((label) => [...new Set(results.filter((result) => result.label === label).map((result) => result.revision))].join(", ")),
    ...(compareTwo ? [""] : []),
  ],
  ...metricNames.map((name) => [
    name,
    ...labels.map((label) => summary(valuesOf(label, name))),
    ...(compareTwo ? [verdict(name, valuesOf(labels[0], name), valuesOf(labels[1], name))] : []),
  ]),
];
const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)));
for (const row of rows) console.log(row.map((cell, column) => cell.padEnd(widths[column])).join("  ").trimEnd());
if (results.some((result) => result.cpuProfiled)) {
  console.log("\nSome runs were CPU-profiled; profiling slows the renderer, so compare them only with each other.");
}
if (compareTwo) {
  const regressions = metricNames.filter((name) => verdict(name, valuesOf(labels[0], name), valuesOf(labels[1], name)) === "regression");
  console.log(`\n${regressions.length} regression${regressions.length === 1 ? "" : "s"}${regressions.length ? `: ${regressions.join(", ")}` : ""}.`);
}
