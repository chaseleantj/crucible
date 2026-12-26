import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { armCost, describeCost, loggedCost } from "../src/cost.js";
import { tempDirectory } from "./support/files.js";
import { identity } from "./support/run.js";

test("an arm reports its time and tokens, and says so when usage is missing", () => {
  const cost = armCost(identity, { wallTimeMs: 5000, usage: { input_tokens: 1000, output_tokens: 2000 } });
  assert.deepEqual(cost?.tokens, { input: 1000, output: 2000, cacheRead: 0, cacheWrite: 0 });
  assert.equal(describeCost(cost), "5s; 1k in, 2k out, 0 cache read, 0 cache write");
  assert.equal(describeCost({ ...cost!, costUsd: 1.442, peakMemoryBytes: 2 * 1024 ** 3 }), "5s; $1.44; 1k in, 2k out, 0 cache read, 0 cache write; peak memory 2.0 GB");
  assert.equal(armCost(identity, undefined), null);
  assert.equal(describeCost(armCost(identity, { wallTimeMs: 1000, usage: null })), "1s; tokens unavailable");
});

test("dollars come from the agent's own last result, and memory from the guest's peak", async (t) => {
  const root = await tempDirectory(t);
  const logs = join(root, "producers", "p-1");
  await mkdir(logs, { recursive: true });
  // A headless run can print several results, each with the cost so far, and a tool can quote the field.
  const lines = [
    { type: "result", total_cost_usd: 1 }, { type: "result", total_cost_usd: 2.5 },
    { type: "user", message: { content: '"total_cost_usd": 99' } },
  ];
  await writeFile(join(logs, "stdout.jsonl"), lines.map((line) => JSON.stringify(line)).join("\n"));
  await writeFile(join(logs, "memory.json"), JSON.stringify({ limitBytes: 10, peakBytes: 7, oomKilled: false }));
  assert.deepEqual(await loggedCost(root, "p-1", "claude"), { costUsd: 2.5, peakMemoryBytes: 7 });
  assert.deepEqual(await loggedCost(root, "p-1", "codex"), { peakMemoryBytes: 7 }, "Codex reports no dollars");
  assert.deepEqual(await loggedCost(root, "p-2", "claude"), {});
});
