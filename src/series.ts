import { describeTokens, dollars } from "./cost.js";
import { duration, table } from "./term.js";
import type { ArmCost, JudgedResult, RunResult, TokenCounts } from "./types.js";
import { isJudged } from "./verdict.js";

const MISSING = "—";
const UNJUDGED = "not judged";
const NONE_JUDGED = "no judged run";

/**
 * Every series with reported runs, and how its arms stand. A run with no
 * judgment produced outputs but ranked nothing, so it is counted and then left
 * out of the tally and the means.
 */
export function renderSeriesIndex(all: RunResult[]): string {
  const bySeries = new Map<string, RunResult[]>();
  for (const result of all) {
    if (!result.series) continue;
    bySeries.set(result.series, [...(bySeries.get(result.series) ?? []), result]);
  }
  if (bySeries.size === 0) return "No series has a reported run yet. Set `series:` in an experiment file to group repeated runs.";
  return table(["series", "runs", "tally", "mean total"], [...bySeries.entries()].map(([name, results]) => {
    const judged = results.filter(isJudged);
    return [name, runCount(results.length, judged.length), tally(judged, MISSING), meanTotals(judged, MISSING)];
  }));
}

/** The runs of one series, oldest first, with the tally underneath. */
export function renderSeries(all: RunResult[], series: string): string {
  const results = all.filter((result) => result.series === series);
  if (results.length === 0) return `No reported run has series "${series}".`;
  const judged = results.filter(isJudged);
  const labels = armLabels(results);
  const rows = results.map((result) => [
    result.runId,
    result.reportedAt.slice(0, 10),
    isJudged(result) ? result.winner : UNJUDGED,
    ...labels.map((label) => total(result, label)),
    isJudged(result) ? percent(result.confidence) : MISSING,
  ]);
  return [
    table(["run", "date", "winner", ...labels, "confidence"], rows),
    "",
    `${runCount(results.length, judged.length)} run${results.length === 1 ? "" : "s"}: ${tally(judged, NONE_JUDGED)}. Mean total: ${meanTotals(judged, NONE_JUDGED)}.`,
    "",
    "Mean per run:",
    table(["arm", "time", "cost", "tokens"], labels.map((label) => [label, meanTime(results, label), meanDollars(results, label), meanTokens(results, label)])),
    "",
    "Totals compare only within a series, where the rubric and task are the same.",
  ].join("\n");
}

/** How many runs a series holds, saying how many of them ranked anything when some did not. */
function runCount(total: number, judged: number): string {
  return judged === total ? String(total) : `${total} (${total - judged} not judged)`;
}

/** The arms of a series, in the run order of its first result, plus any a later run added. */
function armLabels(results: RunResult[]): string[] {
  return [...new Set(results.flatMap((result) => result.arms.map((arm) => arm.label)))];
}

/** Wins per arm, or `empty` when no run in the series was judged. */
function tally(results: JudgedResult[], empty: string): string {
  if (results.length === 0) return empty;
  const ties = results.filter((result) => result.winner === "tie").length;
  const wins = armLabels(results).map((label) => `${label} ${results.filter((result) => result.winner === label).length}`);
  return [...wins, ...(ties > 0 ? [`tie ${ties}`] : [])].join(" · ");
}

function meanTotals(results: JudgedResult[], empty: string): string {
  if (results.length === 0) return empty;
  return armLabels(results).map((label) => {
    const scored = results.filter((result) => result.totals[label] !== undefined);
    if (scored.length === 0) return `${label} ${MISSING}`;
    const mean = scored.reduce((sum, result) => sum + result.totals[label]!, 0) / scored.length;
    return `${label} ${mean.toFixed(2)}`;
  }).join(" · ");
}

function mean(results: RunResult[], label: string, of: (cost: ArmCost) => number | undefined): number | null {
  const values = results.map((result) => result.cost[label]).flatMap((cost) => cost ? of(cost) ?? [] : []);
  return values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function meanTime(results: RunResult[], label: string): string {
  const time = mean(results, label, (cost) => cost.wallTimeMs);
  return time === null ? MISSING : duration(time);
}

/** Across the runs whose agent reported dollars. */
function meanDollars(results: RunResult[], label: string): string {
  const cost = mean(results, label, (spent) => spent.costUsd);
  return cost === null ? MISSING : dollars(cost);
}

/** What one arm spent per run on average, across the runs whose agent reported it. */
function meanTokens(results: RunResult[], label: string): string {
  const counted = results.map((result) => result.cost[label]?.tokens).filter((tokens): tokens is TokenCounts => tokens !== undefined && tokens !== null);
  if (counted.length === 0) return "tokens unavailable";
  const average = (of: (tokens: TokenCounts) => number) => Math.round(counted.reduce((sum, tokens) => sum + of(tokens), 0) / counted.length);
  return describeTokens({
    input: average((tokens) => tokens.input),
    output: average((tokens) => tokens.output),
    cacheRead: average((tokens) => tokens.cacheRead),
    cacheWrite: average((tokens) => tokens.cacheWrite),
  });
}

function total(result: RunResult, label: string): string {
  return isJudged(result) ? result.totals[label]?.toFixed(2) ?? MISSING : MISSING;
}

function percent(value: number): string {
  return `${Math.round(value * 100)}%`;
}
