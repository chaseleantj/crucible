import { appendFile, mkdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { processStartTime, type AgentExecutionOptions } from "./agent.js";
import { UserError } from "./errors.js";
import { runDriven } from "./health.js";
import { readJson, writeJson } from "./json.js";
import type { NormalizedEvent, ProducerStatus, RunState, RunView } from "./types.js";

const VIEW_FILE = "state.json";
const EVENT_FILE = "events.jsonl";
const writeQueues = new Map<string, Promise<void>>();
const LOCK_TIMEOUT_MS = 5_000;
const STALE_LOCK_MS = 30_000;
/** How often a busy agent's row is rewritten; agent.* events always write. */
const HEARTBEAT_INTERVAL_MS = 1_000;

export function initialProducerStatus(): ProducerStatus {
  return { state: "ready", toolCalls: 0 };
}

export async function createRunState(runDir: string, runId: string, producerIds: string[]): Promise<RunView> {
  const now = new Date().toISOString();
  const producers = Object.fromEntries(producerIds.map((id) => [id, initialProducerStatus()]));
  const view: RunView = { runId, state: "prepared", createdAt: now, updatedAt: now, producers };
  await writeJson(join(runDir, VIEW_FILE), view);
  await appendRunEvent(runDir, { time: now, kind: "run.prepared" });
  return view;
}

export async function readRunState(runDir: string): Promise<RunView> {
  return readJson<RunView>(join(runDir, VIEW_FILE));
}

export async function setRunState(runDir: string, state: RunState, expected?: RunState): Promise<RunView> {
  return withRunLock(runDir, async () => {
    const view = await readRunState(runDir);
    if (expected !== undefined && view.state !== expected) return view;
    if (expected === "running" && view.runner?.pid !== process.pid) return view;
    return transition(runDir, view, state);
  });
}

async function transition(runDir: string, view: RunView, state: RunState): Promise<RunView> {
  view.state = state;
  view.updatedAt = new Date().toISOString();
  await writeJson(join(runDir, VIEW_FILE), view);
  await appendRunEvent(runDir, { time: view.updatedAt, kind: `run.${state}` });
  return view;
}

/**
 * Reserve a detached child's PID before releasing the lock. Only that child
 * can then start work. A foreground start takes the same lock before touching
 * any workspace, including when all that remains is the audit.
 */
export async function claimRunner(runDir: string, action: "start" | "judge", launch?: () => number): Promise<RunView> {
  return withRunLock(runDir, async () => {
    const view = await readRunState(runDir);
    const takingOver = launch !== undefined || view.runner?.pid !== process.pid;
    if (view.state === "running" || (takingOver && await runDriven(view))) {
      throw new UserError(`Run is already marked running. Follow it with: crucible status ${view.runId} --watch`);
    }
    if (action === "start" && view.state !== "prepared" && view.state !== "failed" && view.state !== "stopped") {
      throw new UserError(`Run already has complete outputs; current state is ${view.state}`);
    }
    const pid = launch ? launch() : process.pid;
    const processStartedAt = await processStartTime(pid);
    view.runner = { pid, ...(processStartedAt ? { processStartedAt } : {}) };
    if (!launch && action === "start") return transition(runDir, view, "running");
    view.updatedAt = new Date().toISOString();
    await writeJson(join(runDir, VIEW_FILE), view);
    return view;
  });
}

export async function resetProducer(runDir: string, producerId: string): Promise<RunView> {
  return withRunLock(runDir, async () => {
    const view = await readRunState(runDir);
    if (!view.producers[producerId]) throw new Error(`Unknown producer: ${producerId}`);
    view.producers[producerId] = initialProducerStatus();
    view.updatedAt = new Date().toISOString();
    await writeJson(join(runDir, VIEW_FILE), view);
    return view;
  });
}

export async function updateProducer(runDir: string, producerId: string, update: Partial<ProducerStatus>): Promise<RunView> {
  return withRunLock(runDir, async () => {
    const view = await readRunState(runDir);
    const current = view.producers[producerId];
    if (!current) throw new Error(`Unknown producer: ${producerId}`);
    if (current.state === "stopped") return view;
    view.producers[producerId] = { ...current, ...update };
    view.updatedAt = new Date().toISOString();
    await writeJson(join(runDir, VIEW_FILE), view);
    return view;
  });
}

/** Starts the judge's row afresh: a rerun should not inherit the last attempt's clock. */
export async function resetJudge(runDir: string): Promise<RunView> {
  return withRunLock(runDir, async () => {
    const view = await readRunState(runDir);
    view.judge = initialProducerStatus();
    view.updatedAt = new Date().toISOString();
    await writeJson(join(runDir, VIEW_FILE), view);
    return view;
  });
}

export async function updateJudge(runDir: string, update: Partial<ProducerStatus>): Promise<RunView> {
  return withRunLock(runDir, async () => {
    const view = await readRunState(runDir);
    if (view.judge?.state === "stopped") return view;
    view.judge = { ...(view.judge ?? initialProducerStatus()), ...update };
    view.updatedAt = new Date().toISOString();
    await writeJson(join(runDir, VIEW_FILE), view);
    return view;
  });
}

/**
 * The hooks that keep one agent's row current while it runs: the process on
 * start, then its last activity, tool calls and memory as they arrive, at most
 * once a second between tool calls. Every event is appended to the run's log as well.
 */
export function trackAgent(
  runDir: string,
  agentId: string,
  update: (patch: Partial<ProducerStatus>) => Promise<unknown>,
): Pick<Required<AgentExecutionOptions>, "onStarted" | "onEvent" | "onMemory"> {
  let toolCalls = 0;
  let lastStateUpdate = 0;
  return {
    onStarted: async ({ pid, processStartedAt, startedAt }) => {
      await update({ state: "running", pid, ...(processStartedAt ? { processStartedAt } : {}), startedAt, lastActivityAt: startedAt });
      await appendRunEvent(runDir, { time: startedAt, producer: agentId, kind: "agent.started" });
    },
    onEvent: async (event) => {
      if (event.kind === "tool.started") toolCalls += 1;
      await appendRunEvent(runDir, event);
      const now = Date.now();
      // A tool call is always written: it may be the last news for minutes.
      const calling = event.kind === "tool.started";
      if (now - lastStateUpdate >= HEARTBEAT_INTERVAL_MS || calling || event.kind.startsWith("agent.")) {
        lastStateUpdate = now;
        await update({ lastActivityAt: event.time, toolCalls, ...(calling && event.summary ? { doing: event.summary } : {}) });
      }
    },
    // Not activity: a hung agent still holds memory, and must still read as stalled.
    onMemory: async (memory) => { await update({ memory }); },
  };
}

export async function appendRunEvent(runDir: string, event: NormalizedEvent): Promise<void> {
  const path = join(runDir, EVENT_FILE);
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify(event)}\n`, { mode: 0o600 });
}

async function withRunLock<T>(runDir: string, action: () => Promise<T>): Promise<T> {
  const previous = writeQueues.get(runDir) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => { release = resolve; });
  const queued = previous.then(() => next);
  writeQueues.set(runDir, queued);
  await previous;
  let releaseFileLock: (() => Promise<void>) | undefined;
  try {
    releaseFileLock = await acquireFileLock(runDir);
    return await action();
  } finally {
    await releaseFileLock?.();
    release();
    if (writeQueues.get(runDir) === queued) writeQueues.delete(runDir);
  }
}

async function acquireFileLock(runDir: string): Promise<() => Promise<void>> {
  const path = join(runDir, ".state.lock");
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  while (true) {
    try {
      await mkdir(path, { mode: 0o700 });
      return () => rm(path, { recursive: true, force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        const details = await stat(path);
        if (Date.now() - details.mtimeMs > STALE_LOCK_MS) {
          await rm(path, { recursive: true, force: true });
          continue;
        }
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw statError;
      }
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for run state lock: ${runDir}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

export async function readRunEvents(runDir: string): Promise<NormalizedEvent[]> {
  try {
    const content = await readFile(join(runDir, EVENT_FILE), "utf8");
    return content.split("\n").filter(Boolean).map((line) => JSON.parse(line) as NormalizedEvent);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
