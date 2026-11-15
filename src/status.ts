import { watch } from "node:fs";
import { join } from "node:path";
import { armChanges } from "./baseline.js";
import { processMatches } from "./agent.js";
import { guestQueue } from "./harbor.js";
import { agentHealth, elapsedMs, runActive } from "./health.js";
import { readRunState } from "./state.js";
import type { ProducerStatus, ResolvedRun, RunView } from "./types.js";

export async function renderStatus(run: ResolvedRun, queue: GuestQueue = guestQueue()): Promise<string> {
  const view = await readRunState(run.runDir);
  const budget = run.config.producer.timeoutMs;
  const place = queuePlace(run, queue);
  const rows = await Promise.all(Object.entries(view.producers).map(async ([id, producer]) => {
    const changed = await changedFiles(run, id);
    const budgetCell = producer.startedAt ? `${duration(elapsedMs(producer))} / ${duration(budget)}` : "—";
    return [id, liveStatus(producer, budget, place(id)), budgetCell, since(producer.lastActivityAt), String(producer.toolCalls), String(changed)];
  }));
  // A run with no judge never grows a judge row; one that has a judge grows it
  // with the first `crucible judge`.
  if (view.judge && run.config.judge) {
    const judgeBudget = run.config.judge.timeoutMs;
    const budgetCell = view.judge.startedAt ? `${duration(elapsedMs(view.judge))} / ${duration(judgeBudget)}` : "—";
    rows.push(["judge", liveStatus(view.judge, judgeBudget, place(JUDGE)), budgetCell, since(view.judge.lastActivityAt), String(view.judge.toolCalls), "—"]);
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
  const showQueue = runActive(view) && queue.running.length + queue.waiting.length > 0;
  return [
    `${run.runId}  ${dead ? "dead" : view.state}`,
    table(["agent", "state", "elapsed / budget", "last activity", "tools", "changed"], rows),
    ...(errors.length > 0 ? [errors.join("\n")] : []),
    ...interrupted,
    ...(showQueue ? [renderQueue(queue)] : []),
  ].join("\n\n");
}

export async function statusJson(run: ResolvedRun, queue: GuestQueue = guestQueue()): Promise<string> {
  const view = await readRunState(run.runDir);
  const budget = run.config.producer.timeoutMs;
  const place = queuePlace(run, queue);
  const producers = Object.fromEntries(await Promise.all(Object.entries(view.producers).map(async ([id, producer]) => [id, {
    ...progress(producer, budget, place(id)),
    changedFiles: await changedFiles(run, id),
  }])));
  const judge = view.judge && run.config.judge ? progress(view.judge, run.config.judge.timeoutMs, place(JUDGE)) : undefined;
  const dead = await runnerDead(view);
  return JSON.stringify({ runId: run.runId, state: view.state, ...(dead ? { runnerDead: true } : {}), producers, ...(judge ? { judge } : {}), guests: queue }, null, 2);
}

type GuestQueue = ReturnType<typeof guestQueue>;

/** A run marked running whose recorded runner process is gone: nothing will finish it. */
async function runnerDead(view: RunView): Promise<boolean> {
  return view.state === "running" && !!view.runner && !await processMatches(view.runner.pid, view.runner.processStartedAt);
}

/** The judge queues under a fresh j-<hex> id that the run record does not keep, so its guest is matched by prefix. */
const JUDGE = "j-";

/** Where an agent of this run stands in the Mac-wide guest queue: waiting (1 is next), up, or not there. */
function queuePlace(run: ResolvedRun, queue: GuestQueue): (agentId: string) => number | "up" | null {
  return (agentId) => {
    const matches = (label: string) => agentId === JUDGE ? label.startsWith(`${run.runId}/j-`) : label === `${run.runId}/${agentId}`;
    const waiting = queue.waiting.findIndex((guest) => matches(guest.label));
    if (waiting >= 0) return waiting + 1;
    return queue.running.some((guest) => matches(guest.label)) ? "up" : null;
  };
}

function renderQueue(queue: GuestQueue): string {
  const usedMb = queue.running.reduce((total, guest) => total + guest.memoryMb, 0);
  const gib = (mb: number) => `${Math.round(mb / 102.4) / 10} GiB`;
  const rows = [
    ...queue.running.map((guest) => [guest.label || guest.name, guest.leftOver ? "left over, awaiting cleanup" : "running", gib(guest.memoryMb), since(new Date(guest.since * 1000).toISOString())]),
    ...queue.waiting.map((guest, index) => [guest.label || guest.name, `waiting (${ordinal(index + 1)} in line)`, gib(guest.memoryMb), since(new Date(guest.since * 1000).toISOString())]),
  ];
  return [`Guests on this Mac: ${gib(usedMb)} of ${gib(queue.budgetMb)} in use`, table(["guest", "state", "memory", "since"], rows)].join("\n");
}

function ordinal(value: number): string {
  return value === 1 ? "1st" : value === 2 ? "2nd" : value === 3 ? "3rd" : `${value}th`;
}

export async function watchStatus(run: ResolvedRun): Promise<void> {
  const print = async () => {
    process.stdout.write(`\u001b[2J\u001b[H${await renderStatus(run)}\n`);
  };
  const finished = async () => !runActive(await readRunState(run.runDir));
  await print();
  if (await finished()) return;
  await new Promise<void>((resolve, reject) => {
    const watcher = watch(join(run.runDir, "state.json"), { persistent: true }, () => {
      void print().then(async () => {
        if (await finished()) finish();
      }).catch(reject);
    });
    const timer = setInterval(() => {
      void print().then(async () => {
        if (await finished()) finish();
      }).catch(reject);
    }, 2_000);
    const finish = () => { clearInterval(timer); watcher.close(); resolve(); };
    process.once("SIGINT", finish);
    process.once("SIGTERM", finish);
  });
}

function progress(agent: ProducerStatus, timeoutMs: number, place: number | "up" | null) {
  return {
    state: liveStatus(agent, timeoutMs, place),
    elapsedSeconds: agent.startedAt ? Math.floor(elapsedMs(agent) / 1000) : null,
    timeoutSeconds: Math.floor(timeoutMs / 1000),
    silentSeconds: agent.lastActivityAt ? Math.floor((Date.now() - Date.parse(agent.lastActivityAt)) / 1000) : null,
    toolCalls: agent.toolCalls,
    ...(agent.error ? { error: agent.error } : {}),
  };
}

function liveStatus(producer: ProducerStatus, timeoutMs: number, place: number | "up" | null): string {
  if (producer.state === "complete" && producer.timedOut) return "complete (timed out)";
  if (producer.state === "ready" && producer.relaunchAt) {
    const wait = Date.parse(producer.relaunchAt) - Date.now();
    return wait > 0 ? `relaunching in ${duration(wait)}` : "relaunching once the network is up";
  }
  if (producer.state !== "running") return producer.state;
  const health = agentHealth(producer, timeoutMs);
  if (health === "preparing") return typeof place === "number" ? `queued (${ordinal(place)} in line)` : place === "up" ? "preparing guest" : "waiting / preparing";
  return health === "working" ? "running" : health === "process missing" ? "stalled (process missing)" : health;
}

async function changedFiles(run: ResolvedRun, id: string): Promise<number> {
  try {
    return (await armChanges(run, id)).length;
  } catch {
    return 0;
  }
}

function since(value: string | undefined): string {
  return value ? `${duration(Date.now() - Date.parse(value))} ago` : "—";
}

function duration(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m ${seconds % 60}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((header, index) => Math.max(header.length, ...rows.map((row) => row[index]?.length ?? 0)));
  return [headers, ...rows].map((row) => row.map((cell, index) => cell.padEnd(widths[index]!)).join("  ").trimEnd()).join("\n");
}
