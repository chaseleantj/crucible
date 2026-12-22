import { mkdir, mkdtemp, readdir, rename, rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { authProblem, prepareRuntimeDirectories } from "./adapters.js";
import { BROWSER_MEMORY_GUIDANCE, executeAgent, holdSystemAwake, processMatches, processStartTime, runSetup, terminateProcessGroup, type AgentExecutionResult } from "./agent.js";
import { auditRun } from "./audit.js";
import { armChanges, recordBaseline } from "./baseline.js";
import { armFor, assertGuestCompatible, producerFor, runtimeFor, taskFor } from "./config.js";
import { InfrastructureError, UserError, errorMessage, isInfrastructureFailure } from "./errors.js";
import { collectProjectInstructions, copyTree, makeReadOnly, removeTree } from "./files.js";
import { agentAtWork } from "./health.js";
import { readJson, writeJson } from "./json.js";
import { harborChecks, memoryFailure, openHarbor, type HarborSession } from "./harbor.js";
import { COLLECTION_FILE, UNCOLLECTED_FILE, collectAgentOutput } from "./recovery.js";
import { skillLoader, type SkillCatalogEntry } from "./skills.js";
import { subagentLoader, type SubagentCatalogEntry } from "./subagents.js";
import { appendRunEvent, readRunState, recordRunner, resetProducer, setRunState, trackAgent, updateJudge, updateProducer } from "./state.js";
import type { AgentName, ProducerStatus, ResolvedRun, StartCheck } from "./types.js";

/** Produces every pending arm; "stopped" when the run was stopped before the outputs were complete. */
export async function startRun(run: ResolvedRun): Promise<"produced" | "stopped"> {
  assertGuestCompatible(run.config.sandbox, run.config.nodeModules);
  const view = await readRunState(run.runDir);
  if (view.state === "running") {
    throw new UserError(`Run is already marked running. Follow it with: crucible status ${run.runId} --watch, or stop it first: crucible stop ${run.runId}`);
  }
  if (view.state !== "prepared" && view.state !== "failed" && view.state !== "stopped") {
    throw new UserError(`Run already has complete outputs; current state is ${view.state}`);
  }

  const pending = Object.entries(view.producers)
    .filter(([, producer]) => producer.state !== "complete")
    .map(([producerId]) => producerId);
  // Every producer finished but the run never reached "produced": the audit
  // failed after them. Only that step is left to redo.
  if (pending.length === 0) return finishRun(run);

  for (const producerId of pending) await prepareLaunch(run, producerId);
  const checks = await runStartChecks(run, pending.filter((id) => !armFor(run.config, run.assignment.arms[id]!).reuse));
  await writeJson(join(run.runDir, "checks.json"), { checkedAt: new Date().toISOString(), checks });
  const failed = checks.filter((check) => !check.passed);
  if (failed.length > 0) {
    throw new UserError(`Start checks failed:\n${failed.map((check) => `- ${check.name}${check.detail ? `: ${check.detail}` : ""}`).join("\n")}`);
  }

  await setRunState(run.runDir, "running");
  await recordRunner(run.runDir);
  await keepAwake();
  try {
    const results = await Promise.all(pending.map(async (producerId) => ({ producerId, error: await produce(run, producerId) })));
    // Stopped, and maybe started again by another runner: the run is no longer this one's to finish.
    if (!await ownsRun(run)) return "stopped";
    const failures = results.filter((result) => result.error);
    if (failures.length > 0) {
      await setRunState(run.runDir, "failed", "running");
      throw new UserError([
        "One or more producers failed:",
        ...failures.map((failure) => `- ${failure.producerId}: ${failure.error}`),
        `Relaunch the failed arms with: crucible start ${run.runId}`,
      ].join("\n"));
    }
    return await finishRun(run);
  } catch (error) {
    // Whatever stops this runner, the run must not stay "running" with nobody driving it.
    if (await ownsRun(run)) await setRunState(run.runDir, "failed", "running");
    throw error;
  }
}

/** The least pause before an automatic relaunch, so a gateway or network hiccup can pass. */
export const RELAUNCH_DELAY_MS = 60_000;
/** After the pause, how long the relaunch waits for the network to come back before it goes ahead anyway. */
const NETWORK_WAIT_MS = 15 * 60_000;
const RELAUNCH_POLL_MS = 5_000;
/** Any host a producer needs is out of reach when this one is: the default provider, on its TLS port. */
const NETWORK_PROBE = { host: "api.anthropic.com", port: 443 };

/**
 * One producer, relaunched once by the runner itself when the environment
 * failed it: the guest, its network during setup, or the inference gateway. The
 * relaunch is the same one `crucible start` does. A producer that failed on its
 * own work is not relaunched, and neither is one that was stopped.
 */
async function produce(run: ResolvedRun, producerId: string): Promise<string | null> {
  const failure = await relaunchOnce(() => runProducer(run, producerId), async (first) => {
    if (!await stillDriving(run, producerId)) return false;
    const relaunchAt = new Date(Date.now() + RELAUNCH_DELAY_MS).toISOString();
    // Waiting to start again, so the run still reads as at work.
    await updateProducer(run.runDir, producerId, { state: "ready", relaunchAt });
    process.stderr.write(`${producerId}: infrastructure failure, relaunching once the network is up, in ${RELAUNCH_DELAY_MS / 1000}s at the earliest: ${firstLine(first.message)}\n`);
    if (!await waitToRelaunch(run, producerId, Date.parse(relaunchAt))) return false;
    await appendRunEvent(run.runDir, { time: new Date().toISOString(), producer: producerId, kind: "producer.relaunched", summary: first.message });
    await prepareLaunch(run, producerId);
    return true;
  });
  return failure?.message ?? null;
}

/**
 * Waits out the pause, then for the network, giving up at once when the run is
 * stopped or another runner takes it over. Returns whether to relaunch.
 */
async function waitToRelaunch(run: ResolvedRun, producerId: string, earliest: number): Promise<boolean> {
  const deadline = earliest + NETWORK_WAIT_MS;
  while (true) {
    await new Promise((resolve) => setTimeout(resolve, RELAUNCH_POLL_MS));
    if (!await stillDriving(run, producerId)) return false;
    if (Date.now() < earliest) continue;
    if (Date.now() >= deadline || await reachable(NETWORK_PROBE)) return true;
  }
}

/** The run is still running under this runner: `crucible stop` then `start` hands it to a new one. */
async function ownsRun(run: ResolvedRun): Promise<boolean> {
  const view = await readRunState(run.runDir);
  return view.state === "running" && view.runner?.pid === process.pid;
}

/** This runner still owns the run and the producer was not stopped. */
export async function stillDriving(run: ResolvedRun, producerId: string): Promise<boolean> {
  return await ownsRun(run) && (await readRunState(run.runDir)).producers[producerId]?.state !== "stopped";
}

export function reachable(address: { host: string; port: number }, timeoutMs = 5_000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ ...address, timeout: timeoutMs });
    const done = (up: boolean) => { socket.destroy(); resolve(up); };
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

/** Why a producer failed, and whether the environment rather than the producer is to blame. */
export interface ProducerFailure {
  message: string;
  infrastructure: boolean;
}

/** The retry policy on its own: one more launch after an infrastructure failure, if `prepare` lets it go ahead. */
export async function relaunchOnce(
  launch: () => Promise<ProducerFailure | null>,
  prepare: (failure: ProducerFailure) => Promise<boolean>,
): Promise<ProducerFailure | null> {
  const first = await launch();
  if (!first?.infrastructure || !await prepare(first)) return first;
  const second = await launch();
  return second && { ...second, message: `${second.message} (after one automatic relaunch)` };
}

function firstLine(text: string): string {
  return text.split("\n")[0]!.slice(0, 300);
}

/** What happens once every producer is complete: the audit, and the state that lets the judge begin. */
async function finishRun(run: ResolvedRun): Promise<"produced" | "stopped"> {
  const state = (await readRunState(run.runDir)).state;
  if (state === "stopped") return "stopped";
  const audit = await auditRun(run);
  await setRunState(run.runDir, "produced", state);
  if (audit.warnings.length > 0) {
    process.stderr.write(`Audit recorded ${audit.warnings.length} warning(s); they will appear in the report.\n`);
  }
  return "produced";
}

/**
 * A producer workspace is always built the same way, from the pristine copies
 * frozen at prepare time. Relaunching a failed arm, by hand or automatically,
 * is therefore just building it again, with the failed attempt's logs set aside.
 */
async function prepareLaunch(run: ResolvedRun, producerId: string): Promise<void> {
  await setAsideAttempt(run.runDir, producerId);
  await materializeWorkspace(run, producerId);
  await resetProducer(run.runDir, producerId);
}

async function materializeWorkspace(run: ResolvedRun, producerId: string): Promise<void> {
  const producerDir = join(run.tempDir, producerId);
  await removeTree(producerDir);
  await mkdir(join(producerDir, ".runtime", "tmp"), { recursive: true, mode: 0o700 });
  await copyTree(join(run.runDir, "frozen", "source"), join(producerDir, "source"));
  await copyTree(join(run.runDir, "frozen", producerId, "context"), join(producerDir, ".context"));
  await makeReadOnly(join(producerDir, ".context"));
  await prepareRuntimeDirectories(join(producerDir, ".runtime"));
}

/**
 * An earlier attempt's logs move to attempts/<producer>-<n>, so the next
 * attempt's logs, and the tokens counted from them, are its own.
 */
async function setAsideAttempt(runDir: string, producerId: string): Promise<void> {
  const logDir = join(runDir, "producers", producerId);
  if (!(await stat(logDir).catch(() => null))?.isDirectory()) return;
  await mkdir(join(runDir, "attempts"), { recursive: true });
  const earlier = await readdir(join(runDir, "attempts"));
  let attempt = 1;
  while (earlier.includes(`${producerId}-${attempt}`)) attempt++;
  await rename(logDir, join(runDir, "attempts", `${producerId}-${attempt}`));
}

async function runStartChecks(run: ResolvedRun, pending: string[]): Promise<StartCheck[]> {
  const checks: StartCheck[] = [];
  if (pending.length === 0) return checks;
  const producers = pending
    .map((producerId) => armFor(run.config, run.assignment.arms[producerId]!))
    .filter((arm) => !arm.reuse)
    .map((arm) => producerFor(run.config.producer, arm).agent);
  checks.push(...await agentChecks(new Set([...producers, ...(run.config.judge ? [run.config.judge.agent] : [])])));
  checks.push(...await harborChecks());
  return checks;
}

/** Host authentication is checked without requiring host agent installations. */
export async function agentChecks(agents: Iterable<AgentName>): Promise<StartCheck[]> {
  const checks: StartCheck[] = [];
  for (const agent of agents) {
    const problem = await authProblem(agent);
    checks.push({ name: `${agent} auth`, passed: !problem, ...(problem ? { detail: problem } : {}) });
  }
  return checks;
}

let awake = false;

/**
 * Keeps the Mac from idle sleep for as long as this runner lives: through every
 * producer, the queue, the pause before a relaunch, and the judge. A Mac asleep
 * on battery runs its guests only in seconds-long dark wakes, so they lose DNS,
 * miss their vsock deadlines, and fail to stop.
 */
export async function keepAwake(): Promise<void> {
  if (awake) return;
  await holdSystemAwake(process.pid);
  awake = true;
}

/** Where an arm without an estimate stands in the queue. */
const DEFAULT_ESTIMATE_MS = 30 * 60_000;

/**
 * Longest first, so no long arm is left to run alone at the end. A judge goes
 * ahead of every producer: its run has only the verdict left.
 */
export function queuePriority(run: Pick<ResolvedRun, "config" | "assignment">, id: string): number {
  if (id.startsWith("j-")) return Number.MAX_SAFE_INTEGER;
  return armFor(run.config, run.assignment.arms[id]!).estimateMs ?? DEFAULT_ESTIMATE_MS;
}

/** Register the worker before it queues or boots so stop also cancels startup. */
export async function openAgentSession(run: ResolvedRun, id: string, directory: string, agent: AgentName): Promise<HarborSession> {
  const runtime = runtimeFor(run.config);
  const requestedAt = new Date().toISOString();
  const update = (patch: Partial<ProducerStatus>) => id.startsWith("j-") ? updateJudge(run.runDir, patch) : updateProducer(run.runDir, id, patch);
  const session = await openHarbor({
    workspace: directory, cpus: runtime.cpus, memoryMb: runtime.memoryMb, maxConcurrent: runtime.concurrency, label: `${run.runId}/${id}`, priority: queuePriority(run, id),
    onStarted: async ({ pid }) => {
      const processStartedAt = await processStartTime(pid);
      await update({ state: "running", pid, ...(processStartedAt ? { processStartedAt } : {}) });
      const state = await readRunState(run.runDir);
      const row = id.startsWith("j-") ? state.judge : state.producers[id];
      if (row?.state === "stopped" || state.state === "stopped") {
        process.kill(pid, "SIGTERM");
        throw new UserError("Stopped by user");
      }
    },
  });
  try {
    const logDir = id.startsWith("j-") ? join(run.runDir, "judge", "agent") : join(run.runDir, "producers", id);
    await writeJson(join(logDir, "runtime.json"), { requestedAt, readyAt: new Date().toISOString(), ...runtime, ...session.metadata });
    await uploadGuestCatalogs(session, directory);
    const binary = agent === "cursor" ? "cursor-agent" : agent;
    const readiness = await session.execute({ command: binary, args: ["--version"], cwd: "/workspace", timeoutMs: 30_000 });
    if (readiness.memory) await writeJson(join(logDir, "readiness-memory.json"), readiness.memory);
    const oom = memoryFailure(readiness.memory);
    if (oom) throw new UserError(oom);
    if (readiness.code !== 0) throw new UserError(`Guest ${agent} CLI is unavailable: ${readiness.stderr}`);
    return session;
  } catch (error) {
    const leftOver = await session.close();
    if (leftOver) process.stderr.write(`${id}: ${leftOver}\n`);
    throw error;
  }
}

/** Agents need discovery metadata, not the experiment's treatment annotation. */
export function executionCatalog(catalog: Array<Pick<SkillCatalogEntry, "name" | "description" | "path">>): Array<Pick<SkillCatalogEntry, "name" | "description" | "path">> {
  return catalog.map(({ name, description, path }) => ({ name, description, path }));
}

async function uploadGuestCatalogs(session: HarborSession, directory: string): Promise<void> {
  const temporary = await mkdtemp(join(tmpdir(), "crucible-guest-catalogs-"));
  try {
    for (const filename of ["skill-catalog.json", "subagent-catalog.json"]) {
      const source = join(directory, ".context", filename);
      if (!(await stat(source).catch(() => null))?.isFile()) continue;
      const catalog = await readJson<SkillCatalogEntry[]>(source);
      const sanitized = join(temporary, filename);
      await writeJson(sanitized, executionCatalog(catalog));
      await session.upload(sanitized, `/workspace/.context/${filename}`);
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

/**
 * Runs one producer to completion and returns why it failed, or null on
 * success. It never throws: one producer's trouble must not end the runner
 * while the others are still at work.
 */
async function runProducer(run: ResolvedRun, producerId: string): Promise<ProducerFailure | null> {
  try {
    return await launchProducer(run, producerId);
  } catch (error) {
    const message = `Runner error: ${errorMessage(error)}`;
    const completedAt = new Date().toISOString();
    await updateProducer(run.runDir, producerId, { state: "failed", completedAt, lastActivityAt: completedAt, error: message }).catch(() => {});
    return { message, infrastructure: false };
  }
}

async function launchProducer(run: ResolvedRun, producerId: string): Promise<ProducerFailure | null> {
  const producerDir = join(run.tempDir, producerId);
  // The producer and its setup commands start in the project, the way a real
  // session does, so relative paths and hooks behave as they would there.
  const sourceDir = join(producerDir, "source");
  const runtimeDir = join(producerDir, ".runtime");
  const logDir = join(run.runDir, "producers", producerId);
  const arm = armFor(run.config, run.assignment.arms[producerId]!);
  if (arm.reuse) {
    await recordBaseline(run, producerId);
    await removeTree(sourceDir);
    await copyTree(join(run.runDir, "frozen", producerId, "output"), sourceDir);
    await mkdir(logDir, { recursive: true });
    const now = new Date().toISOString();
    await updateProducer(run.runDir, producerId, { state: "complete", completedAt: now, lastActivityAt: now });
    await appendRunEvent(run.runDir, { time: now, producer: producerId, kind: "output.reused", summary: `${arm.reuse.run}/${arm.reuse.arm}; no producer launched` });
    return null;
  }
  const config = producerFor(run.config.producer, arm);
  const fail = async (failure: ProducerFailure): Promise<ProducerFailure> => {
    const completedAt = new Date().toISOString();
    await updateProducer(run.runDir, producerId, { state: "failed", completedAt, lastActivityAt: completedAt, error: failure.message });
    await appendRunEvent(run.runDir, { time: completedAt, producer: producerId, kind: "agent.failed", summary: failure.message });
    return failure;
  };

  let result: AgentExecutionResult;
  let session: HarborSession | undefined;
  try {
    if (config.settings) {
      const frozenSettings = join(producerDir, ".context", "claude-settings.json");
      if (!(await stat(frozenSettings).catch(() => null))?.isFile()) throw new UserError("This run has no frozen Claude settings. Prepare it again with the Harbor runner.");
      config.settings = frozenSettings;
    }
    session = await openAgentSession(run, producerId, producerDir, config.agent);
    const setupFailure = await runSetup({ run, id: producerId, directory: producerDir, cwd: sourceDir, runtimeDir, logDir, config, session });
    if (setupFailure) throw setupFailure.infrastructure ? new InfrastructureError(setupFailure.message) : new UserError(setupFailure.message);
    // Freeze the baseline after setup, matching the files the agent will see.
    await session.collect("source", join(logDir, UNCOLLECTED_FILE));
    await recordBaseline(run, producerId);
    result = await executeAgent({
      run, id: producerId, directory: producerDir, cwd: sourceDir, runtimeDir, logDir,
      prompt: await producerPrompt(run, producerId), config, session,
      ...trackAgent(run.runDir, producerId, (patch) => updateProducer(run.runDir, producerId, patch)),
    });
    const oom = memoryFailure(result.memory);
    const omitted = await collectAgentOutput(session, producerDir, logDir, "source", oom && result.memory ? { error: oom, memory: result.memory } : undefined);
    await writeJson(join(logDir, COLLECTION_FILE), { omitted });
  } catch (error) {
    let message = errorMessage(error);
    if (session) {
      try {
        await collectAgentOutput(session, producerDir, logDir, "source", { error: message });
        await appendRunEvent(run.runDir, {
          time: new Date().toISOString(), producer: producerId, kind: "output.recovered",
          summary: "Partial source collected after runtime failure; producer remains failed",
        });
      } catch (collectionError) {
        message += `; partial output collection failed: ${errorMessage(collectionError)}`;
      }
    }
    return await fail({ message, infrastructure: isInfrastructureFailure(error) });
  } finally {
    const leftOver = await session?.close();
    if (leftOver) {
      await appendRunEvent(run.runDir, { time: new Date().toISOString(), producer: producerId, kind: "guest.left-over", summary: leftOver });
      process.stderr.write(`${producerId}: ${leftOver}\n`);
    }
  }
  if ((await readRunState(run.runDir)).producers[producerId]?.state === "stopped") return { message: "Stopped by user", infrastructure: false };

  const outcome = completionOutcome(result, result.timedOut && await changedSource(run, producerId));
  await updateProducer(run.runDir, producerId, {
    state: outcome.state,
    completedAt: result.completedAt,
    lastActivityAt: result.completedAt,
    toolCalls: result.toolCalls,
    ...(result.exitCode !== null ? { exitCode: result.exitCode } : {}),
    ...(outcome.timedOut ? { timedOut: true } : {}),
    ...(outcome.error ? { error: outcome.error } : {}),
  });
  await appendRunEvent(run.runDir, {
    time: result.completedAt,
    producer: producerId,
    kind: outcome.state === "complete" ? "agent.completed" : "agent.failed",
    ...(outcome.timedOut ? { summary: "timeout; output kept as-is" } : outcome.error ? { summary: outcome.error } : {}),
  });
  await writeJson(join(run.runDir, "cost", `${producerId}.json`), {
    startedAt: result.startedAt,
    completedAt: result.completedAt,
    wallTimeMs: Date.parse(result.completedAt) - Date.parse(result.startedAt),
    usage: result.usage,
  });
  // A producer that ran out of time spent its budget; a relaunch would not be the same comparison.
  return outcome.error ? { message: outcome.error, infrastructure: !result.timedOut && gatewayFailure(result.terminalSummary) } : null;
}

/**
 * The agent's last words name a failure of the model API or the inference
 * gateway in front of it, which a later attempt usually gets past: a 5xx or an
 * overload, or a request that broke in transit, such as a connection error or
 * a response cut short ("ZlibError fetching").
 */
export function gatewayFailure(summary: string | undefined): boolean {
  if (!summary) return false;
  return /\b(?:API Error|status code|unexpected status|HTTP)\D{0,12}5\d\d\b|\b5\d\d (?:Bad Gateway|Service Unavailable|Gateway Time-?out|Internal Server Error)\b|overloaded_error/i.test(summary)
    || /\bAPI Error: (?:Connection error|Request timed out|[^\n]*\bfetching\b|[^\n]*(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket hang up|fetch failed|stream disconnected))/i.test(summary);
}

// A timeout is a safety net, not a verdict: if the producer changed the source,
// the arm counts as complete with that output and the report flags it. A
// producer that timed out without touching the source has nothing to judge,
// so it fails and `crucible start` can relaunch it.
export function completionOutcome(
  result: Pick<AgentExecutionResult, "succeeded" | "timedOut" | "strayProcesses" | "terminalEvent" | "terminalSummary" | "exitCode" | "signal" | "memory">,
  changedSource: boolean,
): { state: "complete" | "failed"; timedOut?: boolean; error?: string } {
  const oom = memoryFailure(result.memory);
  if (oom) return { state: "failed", error: oom };
  if (result.succeeded) return { state: "complete" };
  if (result.timedOut && changedSource) return { state: "complete", timedOut: true };
  // The agent's own last words ("Not logged in", an API error) name the cause
  // far better than the exit code alone.
  const lastWords = result.terminalSummary ? `: ${result.terminalSummary}` : "";
  const error = result.timedOut
    ? "Producer timed out without changing the source"
    : result.strayProcesses
      ? "Producer left child processes running"
      : !result.terminalEvent
        ? `Producer exited without a terminal event${lastWords}`
        : `Producer exited with ${result.exitCode ?? result.signal ?? "unknown status"}${lastWords}`;
  return { state: "failed", error };
}

async function changedSource(run: ResolvedRun, producerId: string): Promise<boolean> {
  return (await armChanges(run, producerId)).length > 0;
}

async function producerPrompt(run: ResolvedRun, producerId: string): Promise<string> {
  const producerDir = join(run.tempDir, producerId);
  const catalog = await readJson<SkillCatalogEntry[]>(join(producerDir, ".context", "skill-catalog.json"));
  const subagents = await readJson<SubagentCatalogEntry[]>(join(producerDir, ".context", "subagent-catalog.json")).catch(() => []);
  // Read from the workspace, not the frozen copy, so a setup command that
  // installs a tool's section into CLAUDE.md is honoured the way it would be
  // in a real project.
  const projectInstructions = await collectProjectInstructions(join(producerDir, "source"));
  const sections = [
    taskFor(run.config, armFor(run.config, run.assignment.arms[producerId]!)),
    "",
    "You start in /workspace/source. Work only inside it; do not modify files outside that directory.",
    BROWSER_MEMORY_GUIDANCE,
    "",
    "Project instructions:",
    projectInstructions || "No project instructions were selected.",
    "",
    skillLoader(catalog, "/workspace/.context", await sharedSnapshots(run, producerDir)),
  ];
  const { agent } = producerFor(run.config.producer, armFor(run.config, run.assignment.arms[producerId]!));
  const subagentSection = subagentLoader(subagents, agent, "/workspace/.context");
  if (subagentSection) sections.push("", subagentSection);
  const inputs = armFor(run.config, run.assignment.arms[producerId]!).inputs;
  if (inputs && Object.keys(inputs).length) sections.push("", "Additional inputs:", ...Object.keys(inputs).map((name) => `/workspace/.context/inputs/${name}`));
  return sections.join("\n");
}

/**
 * The shared folders this arm holds a copy of, whole or through its own
 * candidate's dependency; a clean arm usually has none.
 */
async function sharedSnapshots(run: ResolvedRun, producerDir: string): Promise<string[]> {
  const held: string[] = [];
  for (const folder of run.config.skills.shared) {
    if ((await stat(join(producerDir, ".context", "shared", basename(folder))).catch(() => null))?.isDirectory()) held.push(folder);
  }
  return held;
}

/**
 * Stop every agent the record says is at work, producers and judge alike.
 * One whose process already died with its runner is marked stopped all the
 * same, so the run can be started, judged, or deleted again.
 */
export async function stopRun(run: ResolvedRun): Promise<void> {
  const view = await readRunState(run.runDir);
  const producers = Object.entries(view.producers).filter(([, producer]) => agentAtWork(producer, view.state));
  if (view.state === "running") await setRunState(run.runDir, "stopped");
  for (const [producerId, producer] of producers) await stopAgent(producer, (patch) => updateProducer(run.runDir, producerId, patch));
  const judge = view.judge && agentAtWork(view.judge, view.state) ? view.judge : null;
  if (judge) await stopAgent(judge, (patch) => updateJudge(run.runDir, patch));
  if (producers.length === 0 && !judge && view.state !== "running") throw new UserError("No running producers or judge were found");
  // A run still marked running with no producer at work was left behind by a
  // crash after they finished; marking it stopped lets `crucible start` resume.
  // Stopping only the judge leaves the outputs ready for another `crucible judge`.
  if (producers.length > 0 || view.state === "running") await setRunState(run.runDir, "stopped");
}

async function stopAgent(agent: ProducerStatus, update: (patch: Partial<ProducerStatus>) => Promise<unknown>): Promise<void> {
  await update({ state: "stopped", completedAt: new Date().toISOString(), error: "Stopped by user" });
  if (agent.pid && await processMatches(agent.pid, agent.processStartedAt)) await terminateProcessGroup(agent.pid, 60_000);
}
