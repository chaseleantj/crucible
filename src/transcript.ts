// What an agent did, read from the transcript its CLI printed: `crucible logs
// <run> <arm>`. A run's scores say which arm won; this says whether the arm did
// what the experiment is about, such as open the references it was given.
import { existsSync, statSync } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { adapterFor, describeTool } from "./adapters.js";
import { UserError } from "./errors.js";
import { armFor, producerFor } from "./config.js";
import { runDriven } from "./health.js";
import { armNamed, producerOf } from "./run.js";
import { readRunEvents, readRunState } from "./state.js";
import { columns, duration, fit, paint, rule, tty, wrap } from "./term.js";
import type { AgentName, ResolvedRun } from "./types.js";

export interface Step {
  kind: "text" | "tool" | "error" | "result";
  text: string;
  /** Everything the step holds: a tool's whole input, or its whole output. */
  full: string;
  /** Done by a subagent rather than the agent itself. */
  subagent: boolean;
  /** Joins a tool call to its time in the run's event log. */
  id?: string;
}

type Json = Record<string, unknown>;

const object = (value: unknown): Json => value && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
const string = (value: unknown): string => typeof value === "string" ? value : "";

/** One transcript line as the steps it holds; most lines are bookkeeping and hold none. */
export function readSteps(agent: AgentName, line: string): Step[] {
  let value: Json;
  try { value = object(JSON.parse(line)); }
  catch { return []; }
  if (agent === "claude") return claudeSteps(value);
  if (agent === "codex") return codexSteps(value);
  // Cursor's stream has no shape worth a reader of its own: what the runner makes of it is enough.
  return adapterFor(agent).parseEvent(line, "").flatMap((event): Step[] => {
    if (!event.summary || (event.kind !== "tool.started" && event.kind !== "message.delta")) return [];
    return [{ kind: event.kind === "tool.started" ? "tool" : "text", text: event.summary, full: event.summary, subagent: false, ...(event.nativeId ? { id: event.nativeId } : {}) }];
  });
}

function claudeSteps(value: Json): Step[] {
  const content = object(value.message).content;
  if (!Array.isArray(content)) return [];
  const subagent = Boolean(value.parent_tool_use_id);
  return content.map(object).flatMap((block): Step[] => {
    if (value.type === "assistant" && block.type === "text" && string(block.text).trim()) return [{ kind: "text", text: string(block.text), full: string(block.text), subagent }];
    if (block.type === "tool_use") {
      return [{ kind: "tool", text: describeTool(string(block.name), block.input), full: `${string(block.name)} ${JSON.stringify(block.input, null, 2)}`, subagent, id: string(block.id) }];
    }
    if (block.type !== "tool_result") return [];
    const output = typeof block.content === "string" ? block.content
      : Array.isArray(block.content) ? block.content.map((part) => string(object(part).text) || `[${string(object(part).type)}]`).join("\n") : "";
    return [{ kind: block.is_error === true ? "error" : "result", text: output, full: output, subagent, id: string(block.tool_use_id) }];
  });
}

function codexSteps(value: Json): Step[] {
  const item = object(value.item);
  const id = string(item.id);
  const step = (kind: Step["kind"], text: string, full = text): Step => ({ kind, text, full, subagent: false, ...(id ? { id } : {}) });
  if (value.type === "item.started") {
    if (item.type === "command_execution") return [step("tool", describeTool("shell", { command: item.command }), `shell ${string(item.command)}`)];
    if (item.type === "mcp_tool_call") return [step("tool", `${string(item.server)} ${string(item.tool)}`, JSON.stringify(item.arguments ?? {}, null, 2))];
    if (item.type === "collab_tool_call") return [step("tool", describeTool(string(item.tool), { prompt: item.prompt }), JSON.stringify(item, null, 2))];
    return [];
  }
  if (value.type !== "item.completed") return [];
  if (item.type === "agent_message") return [step("text", string(item.text))];
  if (item.type === "web_search") return [step("tool", describeTool("web search", item))];
  if (item.type === "file_change") {
    const paths = Array.isArray(item.changes) ? item.changes.map((change) => string(object(change).path)).join(", ") : "";
    return [step("tool", `edit: ${paths}`)];
  }
  if (item.type !== "command_execution") return [];
  const output = string(item.aggregated_output);
  return [step(typeof item.exit_code === "number" && item.exit_code !== 0 ? "error" : "result", output)];
}

/** Longest line of a step in a pipe, where nothing else cuts it. */
const PIPE_WIDTH = 400;

/**
 * One step as printed. By default: what the agent said, each tool call on one
 * line, and the start of any output that was an error. With `full`, every tool's
 * whole input and output.
 */
export function renderStep(step: Step, at: string, full: boolean): string | null {
  if (step.kind === "result" && !full) return null;
  const margin = `${at.padStart(7)}  ${step.subagent ? "│ " : ""}`;
  const indent = " ".repeat(margin.length - (step.subagent ? 2 : 0)) + (step.subagent ? "│ " : "");
  const width = Math.min(columns(), 120);
  const lead = paint("dim", margin);
  if (step.kind === "text") {
    const text = tty() ? wrap(step.full, width, indent).trimStart().replace(/^│ /, "") : step.full.replace(/\n/g, `\n${indent}`);
    return `${lead}${text}`;
  }
  const body = full ? step.full.replace(/\n/g, `\n${indent}`) : fit(step.text.replace(/\s+/g, " ").trim(), Math.min(width - margin.length, PIPE_WIDTH));
  if (step.kind === "error") return `${lead}${paint("red", `failed: ${body}`)}`;
  if (step.kind === "result") return `${lead}${paint("dim", body)}`;
  const [, name = body, rest = ""] = full ? /^(\S+)([\s\S]*)$/.exec(body) ?? [] : /^([^:]+)(:.*)?$/s.exec(body) ?? [];
  return `${lead}${paint("cyan", name)}${rest}`;
}

/** Prints what one arm's agent, or the judge, did, and with `follow` keeps printing until nothing drives the run. */
export async function printTranscript(run: ResolvedRun, ref: string, { follow, full }: { follow: boolean; full: boolean }): Promise<void> {
  const judge = ref === "judge" && run.config.judge;
  const arm = judge ? "judge" : armNamed(run.runId, run.config.arms.map(({ label }) => label), ref, run.assignment);
  const id = judge ? "judge" : producerOf(run.assignment, arm);
  const agent = judge ? judge.agent : producerFor(run.config.producer, armFor(run.config, arm)).agent;
  const path = judge ? join(run.runDir, "judge", "agent", "stdout.jsonl") : join(run.runDir, "producers", id, "stdout.jsonl");
  if (!existsSync(path) && !follow) throw new UserError(`${arm} has not started, so it has no transcript.`, { hint: `crucible status ${run.runId} shows where it is.` });
  if (tty()) process.stdout.write(`${rule(`${run.config.name}: ${arm}`)}\n`);

  // The transcript carries no clock of its own; the event log has one per tool call.
  const times = new Map<string, number>();
  let events = 0;
  const readTimes = async () => {
    const all = await readRunEvents(run.runDir);
    for (const event of all.slice(events)) if (event.nativeId && event.kind === "tool.started" && !times.has(event.nativeId)) times.set(event.nativeId, Date.parse(event.time));
    events = all.length;
  };
  let clock = "";
  const print = async (lines: string[]) => {
    const view = await readRunState(run.runDir);
    const began = Date.parse((judge ? view.judge : view.producers[id])?.startedAt ?? "");
    const steps = lines.flatMap((line) => readSteps(agent, line));
    if (steps.length > 0) await readTimes();
    for (const step of steps) {
      const time = step.id ? times.get(step.id) : undefined;
      if (time && began) clock = duration(Math.max(0, time - began)).replace(/ \d+s$/, "");
      const text = renderStep(step, clock, full);
      if (text) process.stdout.write(`${text}\n`);
    }
  };

  let offset = 0;
  while (true) {
    const over = !follow || !await runDriven(await readRunState(run.runDir)) || await finished(run, id);
    if (existsSync(path) && statSync(path).size > offset) {
      const chunk = await readFrom(path, offset);
      offset += chunk.length;
      await print(chunk.toString("utf8").split("\n"));
    }
    if (over) return;
    await sleep(1_000);
  }
}

async function finished(run: ResolvedRun, id: string): Promise<boolean> {
  const view = await readRunState(run.runDir);
  return /^(complete|failed|stopped)$/.test((id === "judge" ? view.judge : view.producers[id])?.state ?? "ready");
}

/** The file from `offset` to the end of its last whole line, so a line or character is never split. */
async function readFrom(path: string, offset: number): Promise<Buffer> {
  if (offset === 0) return wholeLines(await readFile(path));
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc((await handle.stat()).size - offset);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
    return wholeLines(buffer.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

const wholeLines = (bytes: Buffer): Buffer => bytes.subarray(0, bytes.lastIndexOf(0x0a) + 1);
