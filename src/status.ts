import { watch as fsWatch } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { armChanges } from "./baseline.js";
import { processMatches } from "./agent.js";
import { guestSlots } from "./harbor.js";
import { agentHealth, elapsedMs, runActive, runDriven } from "./health.js";
import { pathsConfig } from "./paths.js";
import { loadRun } from "./run.js";
import { readRunState } from "./state.js";
import { scanRuns } from "./store.js";
import { bar, columns, duration, paint, rule, since, table, tty, wrap } from "./term.js";
import type { PathsConfig, ProducerStatus, ResolvedRun, RunState, RunView } from "./types.js";

export async function renderStatus(run: ResolvedRun, slots: Slots = guestSlots(), { slots: withSlots = true } = {}): Promise<string> {
  const view = await readRunState(run.runDir);
  const budget = run.config.producer.timeoutMs;
  const place = slotOf(run, slots);
  const row = (id: string, agent: ProducerStatus, timeoutMs: number, slot: "waiting" | "up" | null, changed: string) => [
    id,
    liveStatus(agent, timeoutMs, slot),
    agent.startedAt ? `${duration(elapsedMs(agent))} / ${duration(timeoutMs)}` : "—",
    since(agent.lastActivityAt),
    String(agent.toolCalls),
    changed,
  ];
  const rows = await Promise.all(Object.entries(view.producers).map(async ([id, producer]) =>
    row(id, producer, budget, place(id), String(await changedFiles(run, id)))));
  // Budgets, kept beside the rows so a terminal can draw each as a bar.
  const fractions = Object.values(view.producers).map((producer) => producer.startedAt ? elapsedMs(producer) / budget : null);
  // A run with no judge never grows a judge row; one that has a judge grows it
  // with the first `crucible judge`.
  if (view.judge && run.config.judge) {
    rows.push(row("judge", view.judge, run.config.judge.timeoutMs, place(JUDGE), "—"));
    fractions.push(view.judge.startedAt ? elapsedMs(view.judge) / run.config.judge.timeoutMs : null);
  }
  const errors = [...Object.entries(view.producers), ...(view.judge ? [["judge", view.judge] as const] : [])]
    .filter(([, agent]) => agent.error)
    .map(([id, agent]) => `${id}: ${agent.error}`);
  const dead = await runnerDead(view);
  const interrupted = dead
    ? [`Dead: the runner (pid ${view.runner!.pid}) exited while the run was marked running, so nothing is driving it. Mark the run stopped with crucible stop ${run.runId}, then start it again.`]
    : view.state === "running" && !view.runner && !runActive(view)
      ? [`No agent is at work: the runner was interrupted. Mark the run stopped with crucible stop ${run.runId}, then start it again.`]
      : [];
  const showSlots = withSlots && runActive(view) && slots.running.length + slots.waiting.length > 0;
  const state = dead ? "dead" : view.state;
  // In a terminal, each agent's budget also shows as a bar of how much it has used.
  const headers = ["agent", "state", "elapsed / budget", ...(tty() ? [""] : []), "last activity", "tools", "changed"];
  const cells = tty() ? rows.map((cells, index) => [...cells.slice(0, 3), fractions[index] == null ? "" : bar(fractions[index]!, 10), ...cells.slice(3)]) : rows;
  const agents = table(headers, cells, {
    flex: 1,
    style: (cell, _index, column) => column === 0 ? paint("bold", cell)
      : column === 1 ? paint(stateColour(cell), cell)
      : column === 3 ? paint("cyan", cell.replace(/░+$/, "")) + paint("dim", cell.match(/░+$/)?.[0] ?? "")
      : cell,
  });
  const width = Math.min(columns(), 100);
  return [
    tty()
      ? `${rule(run.config.name)}\n${paint(["bold", runColour(state)], state)}  ${paint("dim", `${run.runId} · started ${since(view.createdAt)}`)}`
      : `${run.runId}  ${state}  ${run.config.name}`,
    agents,
    ...(errors.length > 0 ? [errors.map((error) => paint("red", tty() ? wrap(error, width) : error)).join("\n")] : []),
    ...interrupted.map((text) => paint("red", tty() ? wrap(text, width) : text)),
    ...(showSlots ? [renderSlots(slots)] : []),
  ].join("\n\n");
}

/** The colour of an agent's state: green at work, yellow when worth a look, red when it needs a hand. */
function stateColour(state: string): "green" | "yellow" | "red" | "dim" | "reset" {
  if (/^(running|preparing guest)$/.test(state)) return "green";
  if (/quiet|near timeout|waiting|relaunching|timed out/.test(state)) return "yellow";
  if (/failed|stalled|stopped/.test(state)) return "red";
  return state === "complete" ? "dim" : "reset";
}

function runColour(state: string): "green" | "yellow" | "red" | "reset" {
  if (state === "running") return "green";
  if (/failed|dead|stopped/.test(state)) return "red";
  return /produced|judged/.test(state) ? "yellow" : "reset";
}

export async function statusJson(run: ResolvedRun, slots: Slots = guestSlots()): Promise<string> {
  const view = await readRunState(run.runDir);
  const budget = run.config.producer.timeoutMs;
  const place = slotOf(run, slots);
  const producers = Object.fromEntries(await Promise.all(Object.entries(view.producers).map(async ([id, producer]) => [id, {
    ...progress(producer, budget, place(id)),
    changedFiles: await changedFiles(run, id),
  }])));
  const judge = view.judge && run.config.judge ? progress(view.judge, run.config.judge.timeoutMs, place(JUDGE)) : undefined;
  const dead = await runnerDead(view);
  return JSON.stringify({ runId: run.runId, state: view.state, ...(dead ? { runnerDead: true } : {}), producers, ...(judge ? { judge } : {}), guestSlots: slots }, null, 2);
}

type Slots = ReturnType<typeof guestSlots>;

/** A run marked running whose recorded runner process is gone: nothing will finish it. */
async function runnerDead(view: RunView): Promise<boolean> {
  return view.state === "running" && !!view.runner && !await processMatches(view.runner.pid, view.runner.processStartedAt);
}

/** The judge takes its slot under a fresh j-<hex> id that the run record does not keep, so its guest is matched by prefix. */
const JUDGE = "j-";

/** Whether an agent of this run is waiting for a guest slot, holds one, or neither. */
function slotOf(run: ResolvedRun, slots: Slots): (agentId: string) => "waiting" | "up" | null {
  return (agentId) => {
    const matches = (label: string) => agentId === JUDGE ? label.startsWith(`${run.runId}/j-`) : label === `${run.runId}/${agentId}`;
    if (slots.waiting.some((guest) => matches(guest.label))) return "waiting";
    return slots.running.some((guest) => matches(guest.label)) ? "up" : null;
  };
}

function renderSlots(slots: Slots): string {
  const age = (seconds: number) => seconds ? since(new Date(seconds * 1000).toISOString()) : "—";
  const rows = [
    ...slots.running.map((guest) => [guest.label || "an older Crucible", "running", age(guest.since)]),
    ...slots.waiting.map((guest) => [guest.label, "waiting for a slot", age(guest.since)]),
  ];
  const capacity = slots.capacity === null ? "" : ` of ${slots.capacity}`;
  return [`Guest slots on this Mac: ${slots.running.length}${capacity} in use, ${slots.waiting.length} waiting`, table(["guest", "state", "since"], rows)].join("\n");
}

/**
 * Every run with an agent at work, each as `crucible status <run-id>` shows it,
 * with the guest slots once at the end: what `crucible status` alone shows.
 */
export async function renderBoard(slots: Slots = guestSlots(), paths: PathsConfig = pathsConfig()): Promise<string> {
  const runs = await activeRuns(paths);
  if (runs.length === 0) {
    const hint = "crucible list shows recent runs and results.";
    return tty() ? `${paint("dim", "Nothing is running.")}  ${paint("dim", hint)}` : `Nothing is running. ${hint}`;
  }
  const views = await Promise.all(runs.map((run) => renderStatus(run, slots, { slots: false })));
  const showSlots = slots.running.length + slots.waiting.length > 0;
  return [...views, ...(showSlots ? [renderSlots(slots)] : [])].join("\n\n");
}

/** The same as JSON: one entry per run at work. */
export async function boardJson(slots: Slots = guestSlots(), paths: PathsConfig = pathsConfig()): Promise<string> {
  const runs = await activeRuns(paths);
  return JSON.stringify(await Promise.all(runs.map(async (run) => JSON.parse(await statusJson(run, slots)) as unknown)), null, 2);
}

/** Runs something is still driving, oldest first. */
export async function activeRuns(paths: PathsConfig = pathsConfig()): Promise<ResolvedRun[]> {
  const { inFlight, unfinished } = scanRuns(paths.runRoot);
  const between = await Promise.all(unfinished.map(async (live) => await runDriven(await readRunState(live.path)) ? live : null));
  const ids = [...inFlight, ...between.filter((live) => live !== null)].map((live) => live.runId).sort();
  const runs = await Promise.all(ids.map((runId) => loadRun(runId, paths).catch(() => null)));
  return runs.filter((run): run is ResolvedRun => run !== null);
}

/**
 * Redraws `render` until `finished` says nothing is left to watch, on every
 * change to a run's state and every two seconds. A terminal sees one frame
 * redrawn in place, which stays on screen when the watch ends with a bell; a
 * pipe gets each changed frame in turn.
 */
export async function watch(render: () => Promise<string>, finished: () => Promise<boolean>, files: string[]): Promise<void> {
  const out = process.stdout;
  let last = "";
  const draw = async (final = false) => {
    const frame = await render();
    if (!tty()) {
      if (frame !== last) out.write(`${last ? "\n" : ""}${frame}\n`);
    } else {
      const footer = paint("dim", final ? `Finished · ${new Date().toLocaleTimeString()}` : `Updated ${new Date().toLocaleTimeString()} · Ctrl-C to stop watching; the run carries on`);
      // A frame taller than the window would scroll on every redraw, so it is cut to fit.
      const room = Math.max(5, (out.rows || 40) - 3);
      const lines = frame.split("\n");
      const shown = lines.length > room ? [...lines.slice(0, room - 1), paint("dim", `… ${lines.length - room + 1} more lines; widen or heighten the window to see them`)] : lines;
      // Home, each line cleared to its end, then everything below cleared: no flicker.
      out.write(`\u001b[H${[...shown, "", footer].map((line) => `${line}\u001b[K`).join("\n")}\n\u001b[J`);
    }
    last = frame;
  };
  if (tty()) out.write("\u001b[?25l\u001b[2J");
  try {
    if (await finished()) {
      await draw(true);
      return;
    }
    await draw();
    await new Promise<void>((resolve, reject) => {
      const watchers = files.map((file) => fsWatch(file, { persistent: true }, () => void tick()));
      const timer = setInterval(() => void tick(), 2_000);
      let busy = false;
      const tick = async () => {
        if (busy) return;
        busy = true;
        try {
          if (await finished()) {
            await draw(true);
            if (tty()) out.write("\u0007");
            stop();
          } else await draw();
        } catch (error) {
          stop();
          reject(error);
        } finally {
          busy = false;
        }
      };
      const stop = () => {
        clearInterval(timer);
        for (const watcher of watchers) watcher.close();
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
        resolve();
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    });
  } finally {
    if (tty()) out.write("\u001b[?25h");
  }
}

/** Follows one run until no agent of it is at work. */
export async function watchStatus(run: ResolvedRun): Promise<void> {
  await watch(() => renderStatus(run), async () => !await runDriven(await readRunState(run.runDir)), [join(run.runDir, "state.json")]);
}

/** Run states that mean someone has to step in before the run can go on. */
const NEEDS_A_HAND: ReadonlySet<RunState> = new Set<RunState>(["running", "failed", "stopped"]);

/**
 * Blocks without drawing until nothing drives the run, then reports where it
 * stands and how long the wait took: the way for an agent that started a run
 * to learn how it ended. It also returns when an agent stalls during the wait,
 * since that is news too; a stall already there when the wait began is not
 * reported again, so waiting once more runs to the end. Not `ok` when the run
 * needs a hand.
 */
export async function waitStatus(run: ResolvedRun, pollMs = 2_000): Promise<{ report: string; ok: boolean }> {
  const began = Date.now();
  const known = new Set(await stalledAgents(run));
  let stalled: string[] = [];
  while (await runDriven(await readRunState(run.runDir))) {
    const now = await stalledAgents(run);
    stalled = now.filter((id) => !known.has(id));
    if (stalled.length > 0) break;
    // An agent that picked up again and stalls a second time is news again.
    for (const id of known) if (!now.includes(id)) known.delete(id);
    await sleep(pollMs);
  }
  const view = await readRunState(run.runDir);
  const waited = `Waited ${duration(Date.now() - began)}`;
  const ending = stalled.length > 0
    ? `${waited}: ${stalled.join(", ")} stalled. The run carries on; wait again to follow it to the end.`
    : `${waited}: nothing is driving ${run.runId} now. It stands at ${view.state}.`;
  return { report: `${await renderStatus(run)}\n\n${ending}`, ok: stalled.length === 0 && !NEEDS_A_HAND.has(view.state) };
}

/** The run's agents that are running but stalled: silent too long, or their process gone. */
async function stalledAgents(run: ResolvedRun): Promise<string[]> {
  const view = await readRunState(run.runDir);
  const agents: [string, ProducerStatus, number][] = Object.entries(view.producers).map(([id, producer]) => [id, producer, run.config.producer.timeoutMs]);
  if (view.judge && run.config.judge) agents.push(["judge", view.judge, run.config.judge.timeoutMs]);
  return agents.filter(([, agent, timeoutMs]) => liveStatus(agent, timeoutMs, null).startsWith("stalled")).map(([id]) => id);
}

/** Follows every run at work until none is. A run that starts meanwhile joins at the next redraw. */
export async function watchBoard(): Promise<void> {
  await watch(() => renderBoard(), async () => (await activeRuns()).length === 0, []);
}

function progress(agent: ProducerStatus, timeoutMs: number, slot: "waiting" | "up" | null) {
  return {
    state: liveStatus(agent, timeoutMs, slot),
    elapsedSeconds: agent.startedAt ? Math.floor(elapsedMs(agent) / 1000) : null,
    timeoutSeconds: Math.floor(timeoutMs / 1000),
    silentSeconds: agent.lastActivityAt ? Math.floor((Date.now() - Date.parse(agent.lastActivityAt)) / 1000) : null,
    toolCalls: agent.toolCalls,
    ...(agent.error ? { error: agent.error } : {}),
  };
}

function liveStatus(producer: ProducerStatus, timeoutMs: number, slot: "waiting" | "up" | null): string {
  if (producer.state === "complete" && producer.timedOut) return "complete (timed out)";
  if (producer.state === "ready" && producer.relaunchAt) {
    const wait = Date.parse(producer.relaunchAt) - Date.now();
    return wait > 0 ? `relaunching in ${duration(wait)}` : "relaunching once the network is up";
  }
  if (producer.state !== "running") return producer.state;
  const health = agentHealth(producer, timeoutMs);
  if (health === "preparing") return slot === "waiting" ? "waiting for a guest slot" : slot === "up" ? "preparing guest" : "waiting / preparing";
  return health === "working" ? "running" : health === "process missing" ? "stalled (process missing)" : health;
}

async function changedFiles(run: ResolvedRun, id: string): Promise<number> {
  try {
    return (await armChanges(run, id)).length;
  } catch {
    return 0;
  }
}
