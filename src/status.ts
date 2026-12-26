// How runs at work are doing. One snapshot of plain data is what `--json`
// prints and what the terminal view draws, so an agent and a person never read
// different things.
import { watch as fsWatch } from "node:fs";
import { totalmem } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { armChanges } from "./baseline.js";
import { processMatches } from "./agent.js";
import { newestReport } from "./find.js";
import { guestSlots } from "./harbor.js";
import { agentHealth, elapsedMs, runDriven } from "./health.js";
import { pathsConfig } from "./paths.js";
import { loadRun, producerOf } from "./run.js";
import { readRunState } from "./state.js";
import { scanRuns } from "./store.js";
import { bar, columns, duration, fit, gigabytes, paint, rule, since, table, tty, wrap } from "./term.js";
import type { MemorySample, PathsConfig, ProducerStatus, ResolvedRun, RunState, RunView } from "./types.js";

type Slots = ReturnType<typeof guestSlots>;

export interface AgentSnapshot {
  /** The arm's label, or "judge": the name `show`, `logs` and the report use. */
  arm: string;
  /** Its folder under `producers/` in the run record. */
  id: string;
  state: string;
  elapsedSeconds: number | null;
  /** The experiment's `estimate` for the arm. */
  expectedSeconds: number | null;
  /** The safety limit after which it is stopped. */
  timeoutSeconds: number;
  silentSeconds: number | null;
  toolCalls: number;
  /** Its last tool call. */
  doing: string | null;
  memory: MemorySample | null;
  /** Files it changed; null until it finishes, since they stay in its guest until then. */
  changedFiles: number | null;
  error?: string;
}

export interface RunSnapshot {
  runId: string;
  name: string;
  state: RunState;
  /** The state in the words a reader needs: producing, judging, dead, and so on. */
  phase: string;
  /** Something is still working on it; when false, `next` is what moves it on. */
  active: boolean;
  startedAt: string;
  agents: AgentSnapshot[];
  /** The command that carries the run on, when nothing else will. */
  next: string | null;
}

export interface GuestsSnapshot {
  capacity: number | null;
  running: number;
  waiting: number;
  /** What the running guests hold between them, and may hold at most, among the runs shown. */
  usedBytes: number;
  limitBytes: number;
  macBytes: number;
}

export interface Snapshot {
  runs: RunSnapshot[];
  /** Runs that broke off in the last day and wait for someone. */
  attention: RunSnapshot[];
  guests: GuestsSnapshot;
  /** The newest finished run, named without its outcome, which a blind reader may not want yet. */
  lastFinished: { runId: string; name: string; reportedAt: string } | null;
}

/** How long a run that broke off is still news. `crucible list` keeps showing it. */
const ATTENTION_MS = 24 * 60 * 60_000;

/** One run as it stands. */
export async function snapshotRun(run: ResolvedRun, slots: Slots = guestSlots()): Promise<RunSnapshot> {
  const view = await readRunState(run.runDir);
  const driven = await underWay(view);
  const dead = view.state === "running" && !driven;
  const place = slotOf(run, slots);
  // The record keeps producers in no telling order; the experiment's own order is the one its reader knows.
  const agents = await Promise.all(run.config.arms.map(async ({ label: arm }) => {
    const id = producerOf(run.assignment, arm);
    const producer = view.producers[id]!;
    return agentSnapshot(arm, id, producer, {
      timeoutMs: run.config.producer.timeoutMs,
      expectedMs: run.config.arms.find(({ label }) => label === arm)?.estimateMs,
      slot: place(id),
      changedFiles: producer.state === "complete" ? await changedFiles(run, id) : null,
    });
  }));
  if (run.config.judge && (view.judge || driven)) {
    agents.push(agentSnapshot("judge", JUDGE, view.judge ?? { state: "ready", toolCalls: 0 }, {
      timeoutMs: run.config.judge.timeoutMs, slot: place(JUDGE), changedFiles: null, ...(view.judge ? {} : { state: "after the arms" }),
    }));
  }
  return {
    runId: run.runId,
    name: run.config.name,
    state: view.state,
    phase: phaseOf(view, driven),
    active: driven,
    startedAt: view.createdAt,
    agents,
    next: driven ? null : nextStep(run, view.state, dead),
  };
}

function agentSnapshot(arm: string, id: string, agent: ProducerStatus, { timeoutMs, expectedMs, slot, changedFiles, state }: {
  timeoutMs: number; expectedMs?: number | undefined; slot: "waiting" | "up" | null; changedFiles: number | null; state?: string;
}): AgentSnapshot {
  return {
    arm,
    id,
    state: state ?? liveStatus(agent, timeoutMs, slot),
    elapsedSeconds: agent.startedAt ? Math.floor(elapsedMs(agent) / 1000) : null,
    expectedSeconds: expectedMs === undefined ? null : Math.floor(expectedMs / 1000),
    timeoutSeconds: Math.floor(timeoutMs / 1000),
    silentSeconds: agent.lastActivityAt ? Math.max(0, Math.floor((Date.now() - Date.parse(agent.lastActivityAt)) / 1000)) : null,
    toolCalls: agent.toolCalls,
    doing: agent.doing ?? null,
    memory: agent.memory ?? null,
    changedFiles,
    ...(agent.error ? { error: agent.error } : {}),
  };
}

/** What the run is doing, from its state and whether anything drives it. */
function phaseOf(view: RunView, driven: boolean): string {
  if (!driven) return view.state === "running" ? "dead" : view.state;
  switch (view.state) {
    case "running": return "producing";
    case "produced": return view.judge?.state === "running" ? "judging" : "produced, moving on";
    case "judged": return "reporting";
    case "reported": return "archiving";
    default: return view.state === "prepared" ? "starting" : view.state;
  }
}

/** The one command that carries a run on once nothing drives it, or null when it is done. */
function nextStep(run: ResolvedRun, state: RunState, dead: boolean): string | null {
  const id = run.runId;
  if (dead) return `crucible stop ${id}, then crucible run ${id} --detach`;
  switch (state) {
    case "prepared":
    case "failed":
    case "stopped": return `crucible run ${id} --detach`;
    case "produced": return run.config.judge ? `crucible judge ${id} --detach` : `crucible capture ${id}`;
    case "judged": return `crucible report ${id}`;
    default: return null;
  }
}

/** The runs named, or every run at work and those that need someone, with this Mac's guests. */
export async function snapshot(named?: ResolvedRun[], slots: Slots = guestSlots(), paths: PathsConfig = pathsConfig()): Promise<Snapshot> {
  const runs = await Promise.all((named ?? await activeRuns(paths)).map((run) => snapshotRun(run, slots)));
  const attention = named ? [] : await needAttention(new Set(runs.map((run) => run.runId)), slots, paths);
  const held = runs.flatMap((run) => run.agents).filter((agent) => atWork(agent)).flatMap((agent) => agent.memory ?? []);
  return {
    runs,
    attention,
    guests: {
      capacity: slots.capacity,
      running: slots.running.length,
      waiting: slots.waiting.length,
      usedBytes: held.reduce((sum, memory) => sum + memory.usedBytes, 0),
      limitBytes: held.reduce((sum, memory) => sum + memory.limitBytes, 0),
      macBytes: totalmem(),
    },
    lastFinished: runs.length > 0 ? null : newestReport({ archiveRoot: paths.archiveRoot, runsRoot: paths.runRoot }),
  };
}

/** Runs left behind lately by a failure, not by someone who stopped or only prepared them. */
async function needAttention(shown: Set<string>, slots: Slots, paths: PathsConfig): Promise<RunSnapshot[]> {
  const { inFlight, unfinished } = scanRuns(paths.runRoot);
  const left = [...inFlight, ...unfinished]
    .filter((run) => !shown.has(run.runId) && /^(running|failed|produced|judged)$/.test(run.state) && Date.now() - Date.parse(run.updatedAt) < ATTENTION_MS);
  const runs = await Promise.all(left.map(async ({ runId }) => {
    try { return await snapshotRun(await loadRun(runId, paths), slots); }
    catch { return null; }
  }));
  return runs.filter((run): run is RunSnapshot => run !== null);
}

/** The snapshot as text: a coloured board in a terminal, plain lines in a pipe. */
export function renderSnapshot({ runs, attention, guests, lastFinished }: Snapshot): string {
  const blocks = runs.map(renderRun);
  if (runs.length === 0) {
    const last = lastFinished ? ` Last finished: ${lastFinished.name}, ${since(lastFinished.reportedAt)} (crucible result ${shortId(lastFinished.runId)}).` : "";
    const line = `Nothing is running.${last}`;
    blocks.push(tty() ? wrap(line, columns()) : line);
  }
  if (attention.length > 0) {
    blocks.push([paint(["bold", "red"], attention.length === 1 ? "1 run needs you" : `${attention.length} runs need you`), ...attention.map((run) => {
      const errors = run.agents.filter((agent) => agent.error).map((agent) => `${agent.arm}: ${agent.error}`);
      return [`  ${paint("cyan", run.runId)}  ${paint("red", run.phase)}  ${run.name}`, ...errors.map((error) => indented(error, 4)), ...(run.next ? [`    ${paint("dim", "Next:")} ${run.next}`] : [])].join("\n");
    })].join("\n"));
  }
  if (guests.running + guests.waiting > 0) blocks.push(paint("dim", describeGuests(guests)));
  return blocks.join("\n\n");
}

function describeGuests(guests: GuestsSnapshot): string {
  const capacity = guests.capacity === null ? "" : ` of ${guests.capacity}`;
  const waiting = guests.waiting > 0 ? `, ${guests.waiting} queued` : "";
  const memory = guests.limitBytes > 0 ? `, using ${gigabytes(guests.usedBytes)} of the ${gigabytes(guests.limitBytes)} they may take on this ${gigabytes(guests.macBytes)} Mac` : "";
  const line = `VMs: ${guests.running}${capacity} running${waiting}${memory}`;
  return tty() ? wrap(line, columns()) : line;
}

function renderRun(run: RunSnapshot): string {
  const started = `started ${since(run.startedAt)}`;
  const lines = [tty()
    ? `${rule(run.name)}\n${paint(["bold", phaseColour(run.phase)], run.phase)}  ${paint("dim", `${run.runId} · ${started}`)}`
    : `${run.runId}  ${run.phase}  ${run.name}  (${started})`, ""];
  // An arm with no estimate leaves a gap; a run with none has no column.
  const expects = run.agents.some((agent) => agent.expectedSeconds !== null);
  const headers = ["arm", "state", "time", ...(expects ? ["expected"] : []), "memory", "tools", ...(tty() ? [] : ["last activity", "doing"])];
  const stateColumn = 1;
  const memoryColumn = expects ? 4 : 3;
  const rows = run.agents.map((agent) => [
    agent.arm,
    agent.state,
    agent.elapsedSeconds === null ? "—" : duration(agent.elapsedSeconds * 1000),
    ...(expects ? [agent.expectedSeconds === null ? "—" : `~${duration(agent.expectedSeconds * 1000)}`] : []),
    memoryCell(agent),
    String(agent.toolCalls),
    ...(tty() ? [] : [agent.silentSeconds === null ? "—" : `${duration(agent.silentSeconds * 1000)} ago`, atWork(agent) ? agent.doing ?? "—" : "—"]),
  ]);
  const [header, ...cells] = table(headers, rows, {
    flex: 0,
    style: (cell, row, column) => column === 0 ? paint("bold", cell)
      : column === stateColumn ? paint(stateColour(cell), cell)
      : column === memoryColumn ? paintMemory(cell, run.agents[row]!)
      : column === 3 ? paint("dim", cell)
      : cell,
  }).split("\n");
  lines.push(header!);
  for (const [index, line] of cells.entries()) {
    const agent = run.agents[index]!;
    lines.push(line);
    const note = noteFor(agent);
    if (note) lines.push(note);
  }
  if (run.next) {
    const dead = run.phase === "dead" ? "The process that ran this is gone, so nothing will finish it. " : "";
    const next = `${dead}Next: ${run.next}`;
    lines.push("", paint(run.phase === "prepared" ? "dim" : "yellow", tty() ? wrap(next, Math.min(columns(), 100)) : next));
  }
  return lines.join("\n");
}

/** What goes under an agent's row: its error, a warning, or in a terminal what it is doing. */
function noteFor(agent: AgentSnapshot): string | null {
  if (agent.error) return paint("red", indented(agent.error, 2));
  if (agent.state === "near timeout") return paint("yellow", indented(`It is stopped at ${duration(agent.timeoutSeconds * 1000)}.`, 2));
  if (agent.state === "complete" && agent.changedFiles === 0) return paint("yellow", indented("It finished without changing a file.", 2));
  if (!tty() || !atWork(agent) || !agent.doing) return null;
  const ago = agent.silentSeconds === null ? "" : `${duration(agent.silentSeconds * 1000)} ago  `;
  return paint("dim", `  ${ago}${fit(agent.doing, columns() - ago.length - 2)}`);
}

/** Memory now against the limit while an agent works, its peak once it has finished. */
function memoryCell(agent: AgentSnapshot): string {
  if (!agent.memory) return "—";
  const { usedBytes, peakBytes, limitBytes } = agent.memory;
  if (!atWork(agent)) return `peak ${gigabytes(peakBytes)}`;
  const amount = `${gigabytes(usedBytes).replace(" GB", "")} of ${gigabytes(limitBytes)}`;
  return tty() ? `${bar(usedBytes / limitBytes, 10)} ${amount}` : `${amount}, peak ${gigabytes(peakBytes)}`;
}

/** Green with room to spare, yellow past 70% of the limit, red past 90%, where the guest is about to be killed. */
function paintMemory(cell: string, agent: AgentSnapshot): string {
  const [, filled = "", empty = "", rest = ""] = /^(█*)(░*)(.*)$/.exec(cell)!;
  if (!filled && !empty) return paint("dim", cell);
  const used = agent.memory!.usedBytes / agent.memory!.limitBytes;
  return `${paint(used >= 0.9 ? "red" : used >= 0.7 ? "yellow" : "green", filled)}${paint("dim", empty)}${rest}`;
}

const atWork = (agent: AgentSnapshot): boolean => /^(running|quiet|stalled|near timeout|booting)/.test(agent.state);

const indented = (text: string, by: number): string => tty() ? wrap(text, Math.min(columns(), 100), " ".repeat(by)) : `${" ".repeat(by)}${text}`;

/** The shortest form that still names a run today; a later run may need more digits. */
export const shortId = (runId: string): string => runId.startsWith("ab-") ? runId.slice(3, 7) : runId;

/** The colour of an agent's state: green at work, yellow when worth a look, red when it needs a hand. */
function stateColour(state: string): "green" | "yellow" | "red" | "dim" {
  if (/^(running|booting)$/.test(state)) return "green";
  if (/failed|stalled|stopped/.test(state)) return "red";
  return /quiet|near timeout|queued|relaunching|timed out/.test(state) ? "yellow" : "dim";
}

function phaseColour(phase: string): "green" | "yellow" | "red" {
  if (/failed|dead|stopped/.test(phase)) return "red";
  return /^(prepared|produced|judged)$/.test(phase) ? "yellow" : "green";
}

/** The judge takes its slot under a fresh j-<hex> id that the run record does not keep, so its guest is matched by prefix. */
const JUDGE = "judge";

/** Whether an agent of this run is waiting for a guest slot, holds one, or neither. */
function slotOf(run: ResolvedRun, slots: Slots): (agentId: string) => "waiting" | "up" | null {
  return (agentId) => {
    const matches = (label: string) => agentId === JUDGE ? label.startsWith(`${run.runId}/j-`) : label === `${run.runId}/${agentId}`;
    if (slots.waiting.some((guest) => matches(guest.label))) return "waiting";
    return slots.running.some((guest) => matches(guest.label)) ? "up" : null;
  };
}

/**
 * Something is working on the run and can finish it. A run marked running
 * whose runner is gone cannot be: its queued arms still read as ready to
 * start, but nothing will start them, and its agents have lost their provider.
 */
export async function underWay(view: RunView): Promise<boolean> {
  if (view.state === "running" && view.runner && !await processMatches(view.runner.pid, view.runner.processStartedAt)) return false;
  return runDriven(view);
}

/** Runs under way, oldest first. */
export async function activeRuns(paths: PathsConfig = pathsConfig()): Promise<ResolvedRun[]> {
  const { inFlight, unfinished } = scanRuns(paths.runRoot);
  const live = await Promise.all([...inFlight, ...unfinished].map(async (run) => await underWay(await readRunState(run.path)) ? run.runId : null));
  const ids = live.filter((runId) => runId !== null).sort();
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

/** Follows the runs named until nothing drives them, or without any, every run at work; one that starts meanwhile joins. */
export async function watchStatus(named?: ResolvedRun[]): Promise<void> {
  const finished = async () => named
    ? !(await Promise.all(named.map(async (run) => underWay(await readRunState(run.runDir))))).some(Boolean)
    : (await activeRuns()).length === 0;
  await watch(async () => renderSnapshot(await snapshot(named)), finished, (named ?? []).map((run) => join(run.runDir, "state.json")));
}

/** Run states that mean someone has to step in before the run can go on. */
const NEEDS_A_HAND: ReadonlySet<RunState> = new Set<RunState>(["running", "failed", "stopped"]);

/**
 * Blocks without drawing until nothing drives any of the runs, by default all
 * those at work, then reports
 * where they stand and how long the wait took: the way for an agent that
 * started them to learn how they ended. It also returns when an agent stalls
 * during the wait, since that is news too; a stall already there when the wait
 * began is not reported again, so waiting once more goes on to the end. Not
 * `ok` when a run needs a hand.
 */
export async function waitStatus(named?: ResolvedRun[], pollMs = 2_000): Promise<{ result: Snapshot; ending: string; ok: boolean }> {
  const began = Date.now();
  const runs = named ?? await activeRuns();
  const stalledNow = async () => (await Promise.all(runs.map(async (run) => (await stalledAgents(run)).map((arm) => runs.length > 1 ? `${run.runId} ${arm}` : arm)))).flat();
  const driven = async () => (await Promise.all(runs.map(async (run) => underWay(await readRunState(run.runDir))))).some(Boolean);
  const known = new Set(await stalledNow());
  let stalled: string[] = [];
  while (await driven()) {
    const now = await stalledNow();
    stalled = now.filter((arm) => !known.has(arm));
    if (stalled.length > 0) break;
    // An agent that picked up again and stalls a second time is news again.
    for (const arm of known) if (!now.includes(arm)) known.delete(arm);
    await sleep(pollMs);
  }
  if (runs.length === 0) return { result: await snapshot(), ending: "There was nothing to wait for.", ok: true };
  const result = await snapshot(runs);
  const waited = `Waited ${duration(Date.now() - began)}`;
  const ending = stalled.length > 0
    ? `${waited}: ${stalled.join(", ")} stalled. The work carries on; wait again to follow it to the end.`
    : `${waited}: nothing is driving ${runs.length === 1 ? runs[0]!.runId : `these ${runs.length} runs`} now. ${result.runs.map((run) => `${runs.length === 1 ? "It" : run.runId} stands at ${run.phase}.`).join(" ")}`;
  return { result, ending, ok: stalled.length === 0 && !result.runs.some((run) => NEEDS_A_HAND.has(run.state)) };
}

/** The run's agents that are running but stalled: silent too long, or their process gone. */
async function stalledAgents(run: ResolvedRun): Promise<string[]> {
  const view = await readRunState(run.runDir);
  const agents: [string, ProducerStatus, number][] = Object.entries(view.producers).map(([id, producer]) => [run.assignment.arms[id] ?? id, producer, run.config.producer.timeoutMs]);
  if (view.judge && run.config.judge) agents.push(["judge", view.judge, run.config.judge.timeoutMs]);
  return agents.filter(([, agent, timeoutMs]) => liveStatus(agent, timeoutMs, null).startsWith("stalled")).map(([arm]) => arm);
}

function liveStatus(producer: ProducerStatus, timeoutMs: number, slot: "waiting" | "up" | null): string {
  if (producer.state === "complete" && producer.timedOut) return "complete (timed out)";
  if (producer.state === "ready" && producer.relaunchAt) {
    const wait = Date.parse(producer.relaunchAt) - Date.now();
    return wait > 0 ? `relaunching in ${duration(wait)}` : "relaunching once the network is up";
  }
  if (producer.state !== "running") return producer.state;
  const health = agentHealth(producer, timeoutMs);
  if (health === "preparing") return slot === "waiting" ? "queued" : "booting";
  return health === "working" ? "running" : health === "process missing" ? "stalled (process missing)" : health;
}

async function changedFiles(run: ResolvedRun, id: string): Promise<number | null> {
  try {
    return (await armChanges(run, id)).length;
  } catch {
    // Its workspace has been cleaned up.
    return null;
  }
}
