import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { claimRunner, setRunState, updateProducer } from "../src/state.js";
import { activeRuns, renderBoard, waitStatus } from "../src/status.js";
import { prepareFixture } from "./support/run.js";

test("a run whose runner is alive between the producers and the judge is still being watched", async (t) => {
  const { run, paths } = await prepareFixture(t);
  await setRunState(run.runDir, "produced");
  assert.deepEqual((await activeRuns(paths)).map((active) => active.runId), [], "no agent at work and no runner");
  // This test's own process stands in for the runner packaging the judge's inputs.
  await claimRunner(run.runDir, "judge");
  assert.deepEqual((await activeRuns(paths)).map((active) => active.runId), [run.runId]);
  assert.match(await renderBoard({ running: [], waiting: [], capacity: null }, paths), new RegExp(`^${run.runId}  produced`));
});

test("a wait lasts as long as the runner does, then says where the run stands", async (t) => {
  const { run } = await prepareFixture(t);
  await setRunState(run.runDir, "produced");
  // A short-lived process stands in for the runner between the producers and the judge.
  const runner = spawn(process.execPath, ["-e", "setTimeout(() => {}, 400)"]);
  await claimRunner(run.runDir, "judge", () => runner.pid!);
  const began = Date.now();
  const { report, ok } = await waitStatus(run, 25);
  assert.ok(Date.now() - began >= 300, "it outlasted the runner");
  assert.match(report, new RegExp(`Waited \\d+s: nothing is driving ${run.runId} now\\. It stands at produced\\.$`));
  assert.equal(ok, true);
});

test("a wait on a run that failed is not ok", async (t) => {
  const { run } = await prepareFixture(t);
  await setRunState(run.runDir, "failed");
  const { report, ok } = await waitStatus(run, 25);
  assert.match(report, /It stands at failed\.$/);
  assert.equal(ok, false);
});

test("a wait ends when an agent stalls, and does not report the same stall twice", async (t) => {
  const { run } = await prepareFixture(t);
  const [first] = Object.keys(run.assignment.arms);
  await setRunState(run.runDir, "running");
  // This test's own process stands in for the agent, silent for just under the
  // stalled line so that it crosses during the wait.
  const silentSince = new Date(Date.now() - 15 * 60_000 + 300).toISOString();
  await updateProducer(run.runDir, first!, { state: "running", pid: process.pid, startedAt: silentSince, lastActivityAt: silentSince });
  const stalled = await waitStatus(run, 25);
  assert.match(stalled.report, new RegExp(`: ${first} stalled\\. The run carries on`));
  assert.equal(stalled.ok, false);

  // Waiting again sits through the stall it already reported, until the run ends.
  let ended = false;
  const again = waitStatus(run, 25).then((result) => { ended = true; return result; });
  await sleep(200);
  assert.equal(ended, false, "the known stall did not end the second wait");
  await updateProducer(run.runDir, first!, { state: "failed" });
  await setRunState(run.runDir, "failed");
  assert.match((await again).report, /nothing is driving/);
});
