import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { producerOf } from "../src/run.js";
import { claimRunner, setRunState, trackAgent, updateProducer } from "../src/state.js";
import { activeRuns, renderSnapshot, snapshot, snapshotRun, waitStatus } from "../src/status.js";
import { prepareFixture } from "./support/run.js";

const NO_GUESTS = { running: [], waiting: [], capacity: null };

test("a run whose runner is alive between the producers and the judge is still being watched", async (t) => {
  const { run, paths } = await prepareFixture(t);
  await setRunState(run.runDir, "produced");
  assert.deepEqual((await activeRuns(paths)).map((active) => active.runId), [], "no agent at work and no runner");
  // This test's own process stands in for the runner packaging the judge's inputs.
  await claimRunner(run.runDir, "judge");
  assert.deepEqual((await activeRuns(paths)).map((active) => active.runId), [run.runId]);
  assert.match(renderSnapshot(await snapshot(undefined, NO_GUESTS, paths)), new RegExp(`^${run.runId}  produced, moving on`));
});

test("a wait lasts as long as the runner does, then says where the run stands", async (t) => {
  const { run } = await prepareFixture(t);
  await setRunState(run.runDir, "produced");
  // A short-lived process stands in for the runner between the producers and the judge.
  const runner = spawn(process.execPath, ["-e", "setTimeout(() => {}, 400)"]);
  await claimRunner(run.runDir, "judge", () => runner.pid!);
  const began = Date.now();
  const { ending, ok } = await waitStatus([run], 25);
  assert.ok(Date.now() - began >= 300, "it outlasted the runner");
  assert.match(ending, new RegExp(`Waited \\d+s: nothing is driving ${run.runId} now\\. It stands at produced\\.$`));
  assert.equal(ok, true);
});

test("a wait on a run that failed is not ok", async (t) => {
  const { run } = await prepareFixture(t);
  await setRunState(run.runDir, "failed");
  const { ending, ok } = await waitStatus([run], 25);
  assert.match(ending, /It stands at failed\.$/);
  assert.equal(ok, false);
});

test("a wait ends when an agent stalls, and does not report the same stall twice", async (t) => {
  const { run } = await prepareFixture(t);
  const [[first, arm]] = Object.entries(run.assignment.arms) as [[string, string]];
  await setRunState(run.runDir, "running");
  // This test's own process stands in for the agent, silent for just under the
  // stalled line so that it crosses during the wait.
  const silentSince = new Date(Date.now() - 15 * 60_000 + 300).toISOString();
  await updateProducer(run.runDir, first, { state: "running", pid: process.pid, startedAt: silentSince, lastActivityAt: silentSince });
  const stalled = await waitStatus([run], 25);
  assert.match(stalled.ending, new RegExp(`: ${arm} stalled\\. The work carries on`));
  assert.equal(stalled.ok, false);

  // Waiting again sits through the stall it already reported, until the run ends.
  let ended = false;
  const again = waitStatus([run], 25).then((result) => { ended = true; return result; });
  await sleep(200);
  assert.equal(ended, false, "the known stall did not end the second wait");
  await updateProducer(run.runDir, first, { state: "failed" });
  await setRunState(run.runDir, "failed");
  assert.match((await again).ending, /nothing is driving/);
});

test("status names arms in the experiment's order, with their memory, and never mistakes a sample for activity", async (t) => {
  const { run } = await prepareFixture(t);
  await claimRunner(run.runDir, "start");
  const id = producerOf(run.assignment, "without-candidate-skill");
  const hooks = trackAgent(run.runDir, id, (patch) => updateProducer(run.runDir, id, patch));
  const silentSince = new Date(Date.now() - 6 * 60_000).toISOString();
  await hooks.onStarted({ pid: process.pid, startedAt: silentSince });
  await hooks.onMemory({ usedBytes: 1.25 * 1024 ** 3, peakBytes: 2 * 1024 ** 3, limitBytes: 2.5 * 1024 ** 3 });
  const { agents } = await snapshotRun(run, NO_GUESTS);
  assert.deepEqual(agents.map(({ arm }) => arm), ["without-candidate-skill", "with-candidate-skill", "judge"]);
  assert.equal(agents[0]!.state, "quiet");
  const drawn = renderSnapshot(await snapshot([run], { ...NO_GUESTS, running: [{ name: "crucible-a", label: `${run.runId}/${id}`, since: 0 }] }));
  assert.match(drawn, /without-candidate-skill +quiet +6m +1\.3 of 2\.5 GB, peak 2\.0 GB/);
  assert.match(drawn, /VMs: 1 running, using 1\.3 GB of the 2\.5 GB they may take/);

  await hooks.onEvent({ time: new Date().toISOString(), kind: "tool.started", summary: "Bash: npm test" });
  assert.equal((await snapshotRun(run, NO_GUESTS)).agents[0]!.doing, "Bash: npm test");
});

test("a run that broke off lately asks for someone, with its error and next command; one that was stopped does not", async (t) => {
  const { run, paths } = await prepareFixture(t);
  await updateProducer(run.runDir, producerOf(run.assignment, "with-candidate-skill"), { state: "failed", error: "Guest ran out of memory" });
  await setRunState(run.runDir, "failed");
  const drawn = renderSnapshot(await snapshot(undefined, NO_GUESTS, paths));
  assert.match(drawn, /^Nothing is running\.\n\n1 run needs you\n/);
  assert.match(drawn, /with-candidate-skill: Guest ran out of memory/);
  assert.ok(drawn.includes(`Next: crucible run ${run.runId} --detach`));
  await setRunState(run.runDir, "stopped");
  assert.deepEqual((await snapshot(undefined, NO_GUESTS, paths)).attention, []);
});
