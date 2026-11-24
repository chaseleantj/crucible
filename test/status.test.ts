import assert from "node:assert/strict";
import test from "node:test";
import { recordRunner, setRunState } from "../src/state.js";
import { activeRuns, renderBoard } from "../src/status.js";
import { prepareFixture } from "./support/run.js";

test("a run whose runner is alive between the producers and the judge is still being watched", async (t) => {
  const { run, paths } = await prepareFixture(t);
  await setRunState(run.runDir, "produced");
  assert.deepEqual((await activeRuns(paths)).map((active) => active.runId), [], "no agent at work and no runner");
  // This test's own process stands in for the runner packaging the judge's inputs.
  await recordRunner(run.runDir);
  assert.deepEqual((await activeRuns(paths)).map((active) => active.runId), [run.runId]);
  assert.match(await renderBoard({ running: [], waiting: [], capacity: null }, paths), new RegExp(`^${run.runId}  produced`));
});
