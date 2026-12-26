import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { adapterFor, type Usage } from "./adapters.js";
import type { GuestMemory } from "./harbor.js";
import { readOptionalJson } from "./json.js";
import { duration, gigabytes } from "./term.js";
import type { AgentIdentity, AgentName, ArmCost, TokenCounts } from "./types.js";

export interface CostRecord {
  wallTimeMs: number;
  usage?: Usage | null;
}

/**
 * What one arm spent: its own usage numbers kept as reported, plus the same
 * counts under one set of names. This is the only place tokens are derived
 * from an agent's usage. Dollars are shown only when the agent reported them
 * itself: a price table here would go stale the moment a provider changed its rates.
 */
export function armCost(identity: AgentIdentity, record: CostRecord | undefined): ArmCost | null {
  if (!record) return null;
  const usage = record.usage ?? null;
  return { wallTimeMs: record.wallTimeMs, usage, tokens: adapterFor(identity.agent).normalizeUsage(usage) };
}

/** What an arm's logs add to its cost record: the dollars its agent reported, and its guest's peak memory. */
export async function loggedCost(runDir: string, producerId: string, agent: AgentName): Promise<Pick<ArmCost, "costUsd" | "peakMemoryBytes">> {
  const logs = join(runDir, "producers", producerId);
  const adapter = adapterFor(agent);
  const costUsd = adapter.collectCost?.(await readFile(join(logs, "stdout.jsonl"), "utf8").catch(() => ""));
  const memory = await readOptionalJson<GuestMemory>(join(logs, "memory.json"));
  return { ...(typeof costUsd === "number" ? { costUsd } : {}), ...(memory ? { peakMemoryBytes: memory.peakBytes } : {}) };
}

export const dollars = (value: number): string => `$${value.toFixed(2)}`;

/** One arm's time, dollars, tokens and memory in a line, naming a missing count of tokens. */
export function describeCost(cost: ArmCost | null): string {
  if (!cost) return "unavailable";
  return [
    duration(cost.wallTimeMs),
    ...(cost.costUsd === undefined ? [] : [dollars(cost.costUsd)]),
    cost.tokens ? describeTokens(cost.tokens) : "tokens unavailable",
    ...(cost.peakMemoryBytes === undefined ? [] : [`peak memory ${gigabytes(cost.peakMemoryBytes)}`]),
  ].join("; ");
}

export function describeTokens(tokens: TokenCounts): string {
  return `${compact(tokens.input)} in, ${compact(tokens.output)} out, ${compact(tokens.cacheRead)} cache read, ${compact(tokens.cacheWrite)} cache write`;
}

/** 364, 110k, 15.2M. */
export function compact(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${Math.round(value / 1_000)}k`;
  return String(value);
}
