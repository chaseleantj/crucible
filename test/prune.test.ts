import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { pathsConfig } from "../src/paths.js";
import { pruneCandidates, pruneOldRuns, pruneRun } from "../src/prune.js";
import { claimRunner } from "../src/state.js";
import type { PathsConfig, RunState } from "../src/types.js";
import { tempDirectory } from "./support/files.js";

async function roots(t: test.TestContext): Promise<PathsConfig> {
  const base = await tempDirectory(t, "crucible-prune-");
  return pathsConfig({
    CRUCIBLE_RUNS_ROOT: join(base, "runs"),
    CRUCIBLE_TEMP_ROOT: join(base, "temp"),
    CRUCIBLE_ARCHIVE_ROOT: join(base, "archive"),
  });
}

interface FakeRun {
  runId: string;
  state: RunState;
  ageDays?: number;
  archived?: boolean;
}

async function writeRun(paths: PathsConfig, { runId, state, ageDays = 0, archived = false }: FakeRun): Promise<void> {
  const runDir = join(paths.runRoot, runId);
  const tempDir = join(paths.tempRoot, runId);
  const createdAt = new Date(Date.now() - ageDays * 24 * 60 * 60 * 1000).toISOString();
  await mkdir(runDir, { recursive: true });
  await mkdir(tempDir, { recursive: true });
  await writeFile(join(runDir, "run.json"), JSON.stringify({ runId, tempDir }));
  await writeFile(join(runDir, "resolved-config.json"), JSON.stringify({ name: `Experiment ${runId}`, arms: [{}, {}] }));
  await writeFile(join(runDir, "state.json"), JSON.stringify({ runId, state, createdAt, updatedAt: createdAt, producers: {} }));
  await writeFile(join(tempDir, "workspace.txt"), "x".repeat(1024));
  if (!archived) return;
  const entry = join(paths.archiveRoot, runId);
  await mkdir(entry, { recursive: true });
  await writeFile(join(entry, "result.json"), JSON.stringify({ runId }));
}

test("prune takes archived finished runs and leaves everything else alone", async (t) => {
  const paths = await roots(t);
  await writeRun(paths, { runId: "ab-00000001", state: "reported", archived: true });
  await writeRun(paths, { runId: "ab-00000002", state: "reported" });
  await writeRun(paths, { runId: "ab-00000003", state: "running", archived: true });
  await writeRun(paths, { runId: "ab-00000004", state: "prepared" });

  const candidates = await pruneCandidates(undefined, paths);
  assert.deepEqual(candidates.map((candidate) => candidate.runId), ["ab-00000001"]);
  assert.equal(candidates[0]!.archived, true);
  assert.ok(candidates[0]!.bytes >= 1024, `${candidates[0]!.bytes} bytes counted`);

  // A dry run only reads: nothing is removed until pruneRun is called.
  for (const runId of ["ab-00000001", "ab-00000002", "ab-00000003", "ab-00000004"]) {
    assert.ok(existsSync(join(paths.runRoot, runId)), `${runId} still present`);
    assert.ok(existsSync(join(paths.tempRoot, runId)), `${runId} workspace still present`);
  }

  await pruneRun(candidates[0]!);
  assert.equal(existsSync(join(paths.runRoot, "ab-00000001")), false);
  assert.equal(existsSync(join(paths.tempRoot, "ab-00000001")), false);
  assert.ok(existsSync(join(paths.archiveRoot, "ab-00000001")), "the archive is never touched");
  for (const runId of ["ab-00000002", "ab-00000003", "ab-00000004"]) {
    assert.ok(existsSync(join(paths.runRoot, runId)), `${runId} kept`);
  }
});

test("a result kept in an underscore folder of the archive does not count as archived", async (t) => {
  const paths = await roots(t);
  await writeRun(paths, { runId: "ab-00000001", state: "reported" });
  await mkdir(join(paths.archiveRoot, "_experiments"), { recursive: true });
  await writeFile(join(paths.archiveRoot, "_experiments", "result.json"), JSON.stringify({ runId: "ab-00000001" }));
  assert.deepEqual(await pruneCandidates(undefined, paths), []);
});

test("--older-than also takes finished unarchived runs past the cutoff, and moves the cutoff for unfinished ones", async (t) => {
  const paths = await roots(t);
  await writeRun(paths, { runId: "ab-00000005", state: "judged", ageDays: 40 });
  await writeRun(paths, { runId: "ab-00000006", state: "reported", ageDays: 3 });
  await writeRun(paths, { runId: "ab-00000007", state: "failed", ageDays: 40 });
  await writeRun(paths, { runId: "ab-00000009", state: "stopped", ageDays: 20 });

  assert.deepEqual((await pruneCandidates(30, paths)).map((candidate) => candidate.runId), ["ab-00000005", "ab-00000007"]);
  assert.deepEqual((await pruneCandidates(undefined, paths)).map((candidate) => candidate.runId), ["ab-00000007", "ab-00000009"]);
});

test("prune leaves a finished run alone while its judge is at work again", async (t) => {
  const paths = await roots(t);
  await writeRun(paths, { runId: "ab-00000008", state: "judged", archived: true });
  const stateFile = join(paths.runRoot, "ab-00000008", "state.json");
  const view = JSON.parse(await readFile(stateFile, "utf8"));
  view.judge = { state: "running", toolCalls: 0, pid: process.pid, startedAt: new Date().toISOString() };
  await writeFile(stateFile, JSON.stringify(view));
  assert.deepEqual(await pruneCandidates(undefined, paths), []);
});

test("a run prunes archived finished runs and unfinished runs past the window, and keeps the rest", async (t) => {
  const paths = await roots(t);
  await writeRun(paths, { runId: "ab-00000010", state: "reported", ageDays: 10, archived: true });
  await writeRun(paths, { runId: "ab-00000011", state: "reported", ageDays: 2, archived: true });
  await writeRun(paths, { runId: "ab-00000012", state: "reported", ageDays: 10 });
  await writeRun(paths, { runId: "ab-00000013", state: "prepared", ageDays: 10, archived: true });
  await writeRun(paths, { runId: "ab-00000014", state: "failed", ageDays: 10 });
  await writeRun(paths, { runId: "ab-00000015", state: "reported", ageDays: 10, archived: true });
  await writeRun(paths, { runId: "ab-00000017", state: "produced", ageDays: 2 });
  // Old and unfinished, but its runner, this test's own process, is still driving it.
  await writeRun(paths, { runId: "ab-00000018", state: "produced", ageDays: 10 });
  await claimRunner(join(paths.runRoot, "ab-00000018"), "judge");

  const pruned = await pruneOldRuns("ab-00000015", paths);
  assert.equal(pruned.count, 3);
  assert.ok(pruned.bytes >= 1024, `${pruned.bytes} bytes counted`);
  assert.equal(existsSync(join(paths.runRoot, "ab-00000010")), false);
  assert.equal(existsSync(join(paths.tempRoot, "ab-00000010")), false);
  assert.ok(existsSync(join(paths.archiveRoot, "ab-00000010")), "the archive is never touched");
  for (const runId of ["ab-00000013", "ab-00000014"]) assert.equal(existsSync(join(paths.runRoot, runId)), false, `${runId} pruned`);
  // Newer, finished but unarchived, still driven, and the run that is calling are all kept.
  for (const runId of ["ab-00000011", "ab-00000012", "ab-00000015", "ab-00000017", "ab-00000018"]) {
    assert.ok(existsSync(join(paths.runRoot, runId)), `${runId} kept`);
  }
});

test("pruning after a run with nothing old reports nothing", async (t) => {
  const paths = await roots(t);
  await writeRun(paths, { runId: "ab-00000016", state: "reported", ageDays: 1, archived: true });
  assert.deepEqual(await pruneOldRuns("ab-00000099", paths), { count: 0, bytes: 0 });
});
