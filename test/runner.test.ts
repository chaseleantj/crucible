import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "node:net";
import test from "node:test";
import { InfrastructureError, UserError, isInfrastructureFailure } from "../src/errors.js";
import { writeJson } from "../src/json.js";
import { completionOutcome, gatewayFailure, queuePriority, reachable, relaunchOnce, startRun, stillDriving, stopRun, type ProducerFailure } from "../src/runner.js";
import { claimRunner, readRunState, setRunState, updateJudge, updateProducer } from "../src/state.js";
import { renderSnapshot, snapshot, snapshotRun, waitStatus } from "../src/status.js";
import { prepareFixture } from "./support/run.js";
import { prepareUnjudged } from "./support/unjudged.js";

test("start refuses a run that is already marked running", async (t) => {
  const { run } = await prepareFixture(t);
  await setRunState(run.runDir, "running");
  await assert.rejects(startRun(run), /already marked running/);
  assert.equal((await readRunState(run.runDir)).state, "running");
});

test("restarting a stopped run with finished producers audits their original outputs", async (t) => {
  const { run } = await prepareUnjudged(t, { "result.txt": "original" });
  await setRunState(run.runDir, "running");
  for (const id of Object.keys(run.assignment.arms)) await updateProducer(run.runDir, id, { state: "complete", toolCalls: 7 });
  await stopRun(run);
  const stopped = await readRunState(run.runDir);
  assert.equal(stopped.state, "stopped");
  assert.equal(await startRun(run), "produced");
  const resumed = await readRunState(run.runDir);
  assert.equal(resumed.state, "produced");
  assert.deepEqual(resumed.producers, stopped.producers);
  const report = JSON.parse(await readFile(join(run.runDir, "audit", "report.json"), "utf8"));
  assert.deepEqual(Object.keys(report.contextChanges).sort(), Object.keys(stopped.producers).sort());
  for (const id of Object.keys(stopped.producers)) {
    assert.equal(await readFile(join(run.tempDir, id, "source", "result.txt"), "utf8"), "original");
  }
});

test("stop marks agents whose runner died stopped, the judge included, instead of refusing", async (t) => {
  const { run } = await prepareFixture(t);
  const dead = spawnSync("/usr/bin/true").pid;
  const [first, second] = Object.keys(run.assignment.arms);
  const startedAt = new Date().toISOString();
  await setRunState(run.runDir, "running");
  await updateProducer(run.runDir, first!, { state: "running", pid: dead, processStartedAt: "gone", startedAt });
  await stopRun(run);
  let view = await readRunState(run.runDir);
  assert.equal(view.state, "stopped");
  assert.deepEqual([view.producers[first!]!.state, view.producers[second!]!.state], ["stopped", "stopped"], "a producer still waiting to start is stopped too");

  await setRunState(run.runDir, "produced");
  await updateJudge(run.runDir, { state: "running", pid: dead, processStartedAt: "gone", startedAt });
  await stopRun(run);
  view = await readRunState(run.runDir);
  assert.equal(view.judge?.state, "stopped");
  assert.equal(view.state, "produced", "stopping the judge leaves the outputs ready to judge again");
  await assert.rejects(stopRun(run), /No running producers or judge/);
});

test("a timed-out producer counts as complete only if it changed the source", () => {
  const failed = { succeeded: false, strayProcesses: false, terminalEvent: false, exitCode: null, signal: "SIGKILL" as const };
  assert.deepEqual(completionOutcome({ ...failed, timedOut: true }, true), { state: "complete", timedOut: true });
  const untouched = completionOutcome({ ...failed, timedOut: true }, false);
  assert.equal(untouched.state, "failed");
  assert.equal(untouched.error, "Producer timed out without changing the source");
  assert.deepEqual(completionOutcome({ succeeded: true, timedOut: false, strayProcesses: false, terminalEvent: true, exitCode: 0, signal: null }, false), { state: "complete" });
  const crash = completionOutcome({ ...failed, timedOut: false, terminalEvent: true, exitCode: 1, terminalSummary: "API error" }, false);
  assert.equal(crash.state, "failed");
  assert.equal(crash.error, "Producer exited with 1: API error");
});

test("kernel-confirmed OOM never counts as a completed or timed-out producer", () => {
  const result = {
    succeeded: true, timedOut: true, strayProcesses: false, terminalEvent: true,
    exitCode: 137, signal: null, memory: { limitBytes: 512 * 1024 ** 2, peakBytes: 513 * 1024 ** 2, oomKilled: true },
  };
  for (const changed of [false, true]) {
    const outcome = completionOutcome(result, changed);
    assert.equal(outcome.state, "failed");
    assert.equal(outcome.timedOut, undefined);
    assert.match(outcome.error!, /out of memory.*limit 512 MiB, peak 513 MiB/);
  }
});

test("an infrastructure failure is relaunched once; a producer's own failure is not", async () => {
  const attempts = (outcomes: Array<ProducerFailure | null>) => {
    const queue = [...outcomes];
    let launches = 0;
    return { launch: async () => { launches += 1; return queue.shift() ?? null; }, count: () => launches };
  };
  const gateway = { message: "Producer exited with 1: API Error: 502 status code (no body)", infrastructure: true };

  const recovered = attempts([gateway, null]);
  const seen: ProducerFailure[] = [];
  assert.equal(await relaunchOnce(recovered.launch, async (failure) => { seen.push(failure); return true; }), null);
  assert.deepEqual([recovered.count(), seen], [2, [gateway]]);

  const twice = attempts([gateway, gateway]);
  const last = await relaunchOnce(twice.launch, async () => true);
  assert.equal(twice.count(), 2, "only once");
  assert.equal(last?.message, `${gateway.message} (after one automatic relaunch)`);

  const ownWork = attempts([{ message: "Producer exited with 1: tests fail", infrastructure: false }]);
  assert.equal((await relaunchOnce(ownWork.launch, async () => true))?.message, "Producer exited with 1: tests fail");
  assert.equal(ownWork.count(), 1);

  const stopped = attempts([gateway]);
  assert.equal(await relaunchOnce(stopped.launch, async () => false), gateway, "a run stopped during the wait is not relaunched");
  assert.equal(stopped.count(), 1);
});

test("failures are classified by where they came from", () => {
  assert.equal(gatewayFailure("API Error: 502 status code (no body). This is a server-side issue"), true);
  assert.equal(gatewayFailure("stream error: unexpected status 503 Service Unavailable"), true);
  assert.equal(gatewayFailure('API Error: 529 {"type":"error","error":{"type":"overloaded_error"}}'), true);
  assert.equal(gatewayFailure('API Error: ZlibError fetching "http://127.0.0.1:57589/v1/messages?beta=true". For more information, pass `verbose: true`'), true);
  assert.equal(gatewayFailure("API Error: Connection error."), true);
  assert.equal(gatewayFailure("API Error: 400 invalid_request_error"), false);
  assert.equal(gatewayFailure("API Error: 401 authentication_error"), false);
  assert.equal(gatewayFailure("Wrote 502 lines to the report"), false);
  assert.equal(gatewayFailure(undefined), false);
  assert.equal(isInfrastructureFailure(new Error("Harbor worker exited (signal)")), true);
  assert.equal(isInfrastructureFailure(new InfrastructureError("Setup command failed with 1 on a network error (DNS): npm ci")), true);
  assert.equal(isInfrastructureFailure(new UserError("Guest ran out of memory")), false);
});

test("longer arms queue ahead of shorter ones, an arm without an estimate counts as 30 minutes, and a judge goes first", async (t) => {
  const { run } = await prepareFixture(t);
  const [first, second] = Object.keys(run.assignment.arms) as [string, string];
  const arm = (id: string) => run.config.arms.find(({ label }) => label === run.assignment.arms[id])!;
  arm(first).estimateMs = 29 * 60_000;
  assert.ok(queuePriority(run, second) > queuePriority(run, first));
  arm(first).estimateMs = 31 * 60_000;
  assert.ok(queuePriority(run, first) > queuePriority(run, second));
  assert.ok(queuePriority(run, "j-judge") > queuePriority(run, first));
});

test("status calls a running run whose runner died dead, and shows which of its guests wait for a slot", async (t) => {
  const { run } = await prepareFixture(t);
  const [first, second] = Object.keys(run.assignment.arms) as [string, string];
  await claimRunner(run.runDir, "start");
  // A worker that registered but is not yet up: its own process is alive.
  await updateProducer(run.runDir, first, { state: "running", pid: process.pid });
  await updateProducer(run.runDir, second, { state: "running", pid: process.pid });
  const now = Date.now() / 1000;
  const queue = {
    capacity: 2,
    running: [{ name: "crucible-a", label: "", since: now - 60 }, { name: "crucible-b", label: `${run.runId}/${first}`, since: now - 30 }],
    waiting: [{ name: "crucible-c", label: `${run.runId}/${second}`, since: now - 10 }],
  };
  const [firstArm, secondArm] = [run.assignment.arms[first], run.assignment.arms[second]];
  const stateOf = async (arm: string | undefined, slots = queue) => (await snapshotRun(run, slots)).agents.find((agent) => agent.arm === arm)!.state;
  assert.equal((await snapshotRun(run, queue)).phase, "producing");
  assert.equal(await stateOf(firstArm), "booting");
  assert.equal(await stateOf(secondArm), "queued");
  assert.match(renderSnapshot(await snapshot([run], queue)), /VMs: 2 of 2 running, 1 queued/);

  // Waiting out the pause before an automatic relaunch is still work in progress, not an interrupted run.
  await updateProducer(run.runDir, second, { state: "ready", relaunchAt: new Date(Date.now() + 45_000).toISOString() });
  assert.match(await stateOf(secondArm, { ...queue, waiting: [] }), /^relaunching in 4\ds$/);
  assert.equal((await snapshotRun(run, queue)).active, true);

  // The runner dies with an arm still queued. That arm reads as ready to start, but nothing will start it.
  await writeJson(join(run.runDir, "state.json"), { ...await readRunState(run.runDir), runner: { pid: spawnSync("/usr/bin/true").pid } });
  const dead = await snapshotRun(run, queue);
  assert.deepEqual([dead.phase, dead.active], ["dead", false]);
  assert.equal(dead.next, `crucible stop ${run.runId}, then crucible run ${run.runId} --detach`);
  assert.match(renderSnapshot(await snapshot([run], queue)), /The process that ran this is gone/);
  const { ok } = await waitStatus([run], 25);
  assert.equal(ok, false, "a wait returns instead of waiting for the dead runner");
});

test("a relaunch goes ahead only while this runner still drives the run: stop, or a new runner, cancels it", async (t) => {
  const { run } = await prepareFixture(t);
  const [producerId] = Object.keys(run.assignment.arms) as [string];
  await claimRunner(run.runDir, "start");
  await updateProducer(run.runDir, producerId, { state: "ready", relaunchAt: new Date().toISOString() });
  assert.equal(await stillDriving(run, producerId), true);

  await stopRun(run);
  assert.equal(await stillDriving(run, producerId), false, "crucible stop during the wait");

  // `crucible start` after the stop: the run is running again, under another runner.
  await setRunState(run.runDir, "running");
  await writeJson(join(run.runDir, "state.json"), { ...await readRunState(run.runDir), runner: { pid: spawnSync("/usr/bin/true").pid! } });
  await updateProducer(run.runDir, producerId, { state: "ready" });
  assert.equal(await stillDriving(run, producerId), false, "the old runner must not relaunch under the new one");
});

test("the network probe tells a listening port from a closed one", async (t) => {
  const server = createServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address() as { port: number };
  assert.equal(await reachable({ host: "127.0.0.1", port }), true);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  assert.equal(await reachable({ host: "127.0.0.1", port }, 1_000), false);
});
