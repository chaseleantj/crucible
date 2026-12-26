// What a person reads and opens once a run has a result: `crucible result`
// prints it, `crucible show` opens the report or serves one arm's output.
import { spawnSync } from "node:child_process";
import { basename, dirname, join } from "node:path";
import { ARTIFACT_VIEW_FLAG } from "./artifact-view.js";
import { compact, describeTokens, dollars, loggedCost } from "./cost.js";
import { UserError } from "./errors.js";
import { entryOf, readResult, type FoundRun } from "./find.js";
import { describeOutcome, NOT_JUDGED_NOTE } from "./html.js";
import { armNamed, loadRun, producerOf } from "./run.js";
import { readRunState } from "./state.js";
import { isDirectory, isFile } from "./scan-files.js";
import { shortId } from "./status.js";
import { armOutput, artifactPages } from "./store.js";
import { serveOutputs } from "./serve.js";
import { columns, done, duration, either, fit, gigabytes, paint, rule, short, suggest, table, tty, wrap } from "./term.js";
import type { AgentIdentity, ArmCost, RunResult, TokenCounts } from "./types.js";
import { isJudged } from "./verdict.js";

/** A run's result in the terminal: the outcome, the scores, what each arm cost, and the warnings. */
export async function renderResult(found: FoundRun): Promise<string> {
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

  const costs = await Promise.all(labels.map((label) => costOf(found, result, label)));
  const agents = labels.map((label) => agentName(result.producers[label]));
  // Arms that differ by a skill share one agent, which is said once.
  const shared = agents.length > 1 && new Set(agents).size === 1;
  if (shared) lines.push(`${paint("dim", "Every arm ran on")} ${agents[0]}`, "");
  lines.push(table(["arm", ...(shared ? [] : ["agent"]), "time", "cost", "tokens", "peak memory"], labels.map((label, index) => {
    const cost = costs[index];
    return [
      label,
      ...(shared ? [] : [agents[index]!]),
      cost ? duration(cost.wallTimeMs) : "—",
      cost?.costUsd === undefined ? "—" : dollars(cost.costUsd),
      cost?.tokens ? tokensCell(cost.tokens) : "unavailable",
      cost?.peakMemoryBytes === undefined ? "—" : gigabytes(cost.peakMemoryBytes),
    ];
  }), { flex: 0, style: (cell, _row, column) => column === 0 ? paint("bold", cell) : cell }));

  if (result.warnings.length > 0) {
    lines.push("", paint(["bold", "yellow"], `${result.warnings.length} ${result.warnings.length === 1 ? "warning" : "warnings"}`));
    for (const warning of result.warnings) {
      lines.push(tty() ? `${paint("yellow", "  ⚠")} ${wrap(warning, width, "    ").trimStart()}` : `  - ${warning}`);
    }
  }

  const report = reportOf(found);
  const id = shortId(found.runId);
  lines.push("");
  if (report) lines.push(`${paint("dim", "Report")}  ${short(report)}`);
  lines.push(paint("dim", `crucible show ${id} opens the report; crucible compare ${id} opens its outputs side by side.`));
  return lines.join("\n");
}

/** An agent's model and effort, with its CLI's name when the model does not already give it away. */
function agentName(agent: AgentIdentity | undefined): string {
  if (!agent) return "—";
  return [agent.model?.startsWith(agent.agent) ? null : agent.agent, agent.model, agent.effort && `${agent.effort} effort`].filter(Boolean).join(", ");
}

/** An arm's cost as reported; a result sealed before dollars and memory were kept gets them from the run record, while there is one. */
async function costOf(found: FoundRun, result: RunResult, label: string): Promise<ArmCost | null> {
  const cost = result.cost[label] ?? null;
  const producer = result.producers[label];
  if (!cost || !producer || !found.record || cost.peakMemoryBytes !== undefined) return cost;
  try {
    const run = await loadRun(found.runId);
    return { ...cost, ...await loggedCost(run.runDir, producerOf(run.assignment, label), producer.agent) };
  } catch {
    return cost;
  }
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
export async function serveArm(found: FoundRun, ref: string, page?: string): Promise<void> {
  const { arm, folder, pages } = await outputOf(found, ref);
  const chosen = page ?? pages[0];
  if (!chosen) throw new UserError(`${arm}'s output has no HTML, SVG, or Markdown page to open.`, { hint: `Its files are in ${short(folder)}.` });
  if (!pages.includes(chosen)) {
    const near = suggest(chosen, pages);
    throw new UserError(`${arm} has no page ${chosen}.`, { hint: near.length ? `Did you mean ${either(near)}?` : `Pages: ${either(pages.slice(0, 8))}.` });
  }
  const servers = await serveOutputs(dirname(folder), [basename(folder)], (path) => process.stderr.write(paint("yellow", `  The page asked for ${path}, which is not there, so it may not look as the arm made it.\n`)));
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

/** The arm labels of a run, in the experiment's order, from its result or, before there is one, its record. */
export async function labelsOf(found: FoundRun): Promise<string[]> {
  const result = readResult(found);
  if (result) return result.arms.map((arm) => arm.label);
  return found.record ? (await loadRun(found.runId)).config.arms.map((arm) => arm.label) : [];
}

/**
 * One arm's output folder, the archived copy, else the producer workspace while
 * the run record still has one, and its pages, the one that stands for it
 * first. An arm can be looked at as soon as it finishes, while others work on.
 */
export async function outputOf(found: FoundRun, ref: string): Promise<{ arm: string; folder: string; pages: string[] }> {
  const run = found.record ? await loadRun(found.runId).catch(() => null) : null;
  const arm = armNamed(found.runId, await labelsOf(found), ref, run?.assignment);
  const archived = entryOf(found);
  const kept = archived && join(archived.path, "outputs", arm);
  if (kept && isDirectory(kept)) return { arm, folder: kept, pages: archived.pages[arm] ?? [] };
  if (run) {
    const id = producerOf(run.assignment, arm);
    const state = (await readRunState(run.runDir)).producers[id]?.state;
    const folder = join(run.tempDir, id, "source");
    // Until an agent ends, the folder here holds only the project it was given.
    if (state === "ready" || state === "running") throw new UserError(`${arm} has not finished, and its files stay in its VM until then.`, { hint: `crucible logs ${found.runId} ${arm} -f follows what it is doing.` });
    if (isDirectory(folder)) return { arm, folder, pages: artifactPages(folder, armOutput(folder, readResult(found)?.shots?.arms[arm])) };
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

/** Opens a file or address in the default app. */
export function openFile(target: string): void {
  const opened = spawnSync("open", [target], { stdio: "ignore" });
  if (opened.status !== 0) throw new Error(`Could not open ${target}`);
}
