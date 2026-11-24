// What a person reads and opens once a run has a result: `crucible result`
// prints it, `crucible show` opens the report or serves one arm's output.
import { spawnSync } from "node:child_process";
import { basename, dirname, join } from "node:path";
import { ARTIFACT_VIEW_FLAG } from "./artifact-view.js";
import { compact, describeTokens } from "./cost.js";
import { UserError } from "./errors.js";
import { entryOf, readResult, type FoundRun } from "./find.js";
import { describeOutcome, NOT_JUDGED_NOTE } from "./html.js";
import { loadRun, producerOf } from "./run.js";
import { isDirectory, isFile } from "./scan-files.js";
import { armOutput, artifactPages } from "./store.js";
import { serveOutputs } from "./serve.js";
import { columns, done, duration, either, fit, paint, rule, short, suggest, table, tty, wrap } from "./term.js";
import type { RunResult, TokenCounts } from "./types.js";
import { isJudged } from "./verdict.js";

/** A run's result in the terminal: the outcome, the scores, what each arm cost, and the warnings. */
export function renderResult(found: FoundRun): string {
  const result = readResult(found);
  if (!result) throw new UserError(`${found.runId} has no result yet.`, { hint: `crucible status ${found.runId} shows where it is.` });
  const width = Math.min(columns(), 100);
  const labels = result.arms.map((arm) => arm.label);
  const lines: string[] = [];

  const facts = [found.runId, result.reportedAt.slice(0, 10), result.series && `series ${result.series}`, result.environment && `${result.environment} skills`].filter(Boolean);
  lines.push(tty() ? `${rule(result.name)}\n${paint("dim", facts.join(" · "))}` : `${result.name}\n${facts.join(" · ")}`, "");
  // A long task is the experiment's prompt; the first lines are enough to recognise it.
  const task = wrap(result.task, width, "  ").split("\n");
  lines.push(paint("bold", "Task"), ...(tty() && task.length > 4 ? [...task.slice(0, 4), paint("dim", "  …")] : task), "");

  if (isJudged(result)) {
    const outcome = describeOutcome(result);
    lines.push(`${paint(["bold", "green"], outcome)}  ${paint("dim", `judge ${Math.round(result.confidence * 100)}% confident`)}`);
    if (result.summary) lines.push(wrap(result.summary, width, "  "));
    lines.push("");
    // The best score in each row stands out, so a criterion's leader reads at a glance.
    const rows = [
      ...result.scores.map((score) => [score.criterion, `${Math.round(score.weight * 100) / 100}`, ...labels.map((label) => String(score.scores[label] ?? "—"))]),
      ["total", "", ...labels.map((label) => result.totals[label]?.toFixed(2) ?? "—")],
    ];
    lines.push(table(["criterion", "weight", ...labels], rows, {
      flex: 0,
      style: (cell, index, column) => {
        if (column < 2) return index === rows.length - 1 ? paint("bold", cell) : cell;
        const values = rows[index]!.slice(2).map(Number);
        const best = Math.max(...values.filter(Number.isFinite));
        return Number(cell) === best && values.filter((value) => value === best).length < values.length ? paint(["bold", "green"], cell) : cell;
      },
    }), "");
    if (labels.length > 1) {
      const guess = result.referenceGuess;
      lines.push(guess.arm === null
        ? paint("dim", "The judge could not tell which arm was the control.")
        : paint("dim", `The judge took ${guess.arm} for the control at ${Math.round(guess.confidence * 100)}%, ${guess.correct ? "correctly" : "wrongly"}.`), "");
    }
  } else {
    lines.push(wrap(NOT_JUDGED_NOTE, width), "");
  }

  lines.push(table(["arm", "agent", "time", "tokens"], labels.map((label) => {
    const producer = result.producers[label];
    const cost = result.cost[label];
    return [
      label,
      producer ? [producer.agent, producer.model, producer.effort].filter(Boolean).join(" · ") : "—",
      cost ? duration(cost.wallTimeMs) : "—",
      cost?.tokens ? tokensCell(cost.tokens) : "unavailable",
    ];
  }), { flex: 3, style: (cell, _row, column) => column === 0 ? paint("bold", cell) : cell }));

  if (result.warnings.length > 0) {
    lines.push("", paint(["bold", "yellow"], `${result.warnings.length} ${result.warnings.length === 1 ? "warning" : "warnings"}`));
    for (const warning of result.warnings) {
      lines.push(tty() ? `${paint("yellow", "  ⚠")} ${wrap(warning, width, "    ").trimStart()}` : `  - ${warning}`);
    }
  }

  const report = reportOf(found);
  // The shortest form that still names it today; a later run may need more digits.
  const id = found.runId.startsWith("ab-") ? found.runId.slice(3, 7) : found.runId;
  lines.push("");
  if (report) lines.push(`${paint("dim", "Report")}  ${short(report)}`);
  lines.push(paint("dim", `crucible show ${id} opens the report; crucible show ${id} <arm> opens an arm's output live.`));
  return lines.join("\n");
}

/**
 * Every input token, with how much of it came from the cache, then the output:
 * in a terminal the four counts are more than a column can hold.
 */
function tokensCell(tokens: TokenCounts): string {
  if (!tty()) return describeTokens(tokens);
  const input = tokens.input + tokens.cacheRead + tokens.cacheWrite;
  const cached = input > 0 ? ` (${Math.round((tokens.cacheRead / input) * 100)}% cached)` : "";
  return `${compact(input)} in${cached} · ${compact(tokens.output)} out`;
}

/** Opens the run's report.html in the default browser. */
export function openReport(found: FoundRun): void {
  const report = reportOf(found);
  if (!report) throw new UserError(`${found.runId} has no report yet.`, { hint: `crucible report ${found.runId} writes one once it is judged or captured.` });
  openFile(report);
  process.stdout.write(`${done(`Opened the report for ${paint(["bold", "cyan"], found.runId)}`)}  ${paint("dim", short(report))}\n`);
}

/**
 * Serves one arm's output on a loopback port and opens the page that stands
 * for it, until Ctrl-C. Served rather than opened as a file, so module scripts,
 * fetches, and decks run as they did for the judge.
 */
export async function serveArm(found: FoundRun, arm: string, page?: string): Promise<void> {
  const { folder, pages } = await outputOf(found, arm);
  const chosen = page ?? pages[0];
  if (!chosen) throw new UserError(`${arm}'s output has no HTML, SVG, or Markdown page to open.`, { hint: `Its files are in ${short(folder)}.` });
  if (!pages.includes(chosen)) {
    const near = suggest(chosen, pages);
    throw new UserError(`${arm} has no page ${chosen}.`, { hint: near.length ? `Did you mean ${either(near)}?` : `Pages: ${either(pages.slice(0, 8))}.` });
  }
  const servers = await serveOutputs(dirname(folder), [basename(folder)]);
  const url = new URL(chosen.split("/").map(encodeURIComponent).join("/"), servers.served[0]!.url);
  // An SVG or Markdown file opens on the same plain page the captures used.
  if (/\.(svg|md|markdown)$/i.test(chosen)) url.searchParams.set(ARTIFACT_VIEW_FLAG, "");
  openFile(url.href);
  const others = pages.filter((other) => other !== chosen);
  process.stdout.write([
    done(`Serving ${paint(["bold", "cyan"], arm)}'s ${chosen} at ${paint("underline", url.href)}`),
    ...(others.length > 0 ? [paint("dim", `  Also: ${fit(others.join(", "), columns() - 10)}`)] : []),
    paint("dim", "  Ctrl-C to stop serving."),
    "",
  ].join("\n"));
  await new Promise<void>((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  await servers.close();
}

/** The arm labels of a run, from its result, for a mistyped arm's suggestions. */
function labelsOf(result: RunResult | null): string[] {
  return result?.arms.map((arm) => arm.label) ?? [];
}

/**
 * One arm's output folder, the archived copy, else the producer workspace while
 * the run record still has one, and its pages, the one that stands for it first.
 */
async function outputOf(found: FoundRun, arm: string): Promise<{ folder: string; pages: string[] }> {
  const result = readResult(found);
  const labels = labelsOf(result);
  if (!labels.includes(arm)) {
    const near = suggest(arm, labels);
    throw new UserError(`${found.runId} has no arm ${arm}.`, { hint: near.length ? `Did you mean ${either(near)}?` : `Its arms: ${either(labels)}.` });
  }
  const archived = entryOf(found);
  const kept = archived && join(archived.path, "outputs", arm);
  if (kept && isDirectory(kept)) return { folder: kept, pages: archived.pages[arm] ?? [] };
  if (found.record) {
    const run = await loadRun(found.runId);
    const folder = join(run.tempDir, producerOf(run.assignment, arm), "source");
    if (isDirectory(folder)) return { folder, pages: artifactPages(folder, armOutput(folder, result?.shots?.arms[arm])) };
  }
  throw new UserError(`${arm}'s output is gone: the run was archived without it and its workspace was cleaned.`, {
    hint: "crucible show opens the report, which keeps the captures.",
  });
}

function reportOf(found: FoundRun): string | null {
  const archived = entryOf(found)?.report;
  if (archived && archived.endsWith(".html")) return archived;
  const local = found.record ? join(found.record, "report.html") : null;
  return local && isFile(local) ? local : archived ?? null;
}

function openFile(target: string): void {
  const opened = spawnSync("open", [target], { stdio: "ignore" });
  if (opened.status !== 0) throw new Error(`Could not open ${target}`);
}
