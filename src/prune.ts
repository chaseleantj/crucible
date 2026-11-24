import { archiveOf } from "./archive.js";
import { removeTree, treeSize } from "./files.js";
import { runDriven } from "./health.js";
import { pathsConfig } from "./paths.js";
import { cleanRun } from "./report.js";
import { listRuns, loadRunLocation } from "./run.js";
import type { PathsConfig, RunLocation, RunState } from "./types.js";

/**
 * A run whose work is over: judged, reported, or already cleaned. Everything
 * else — prepared, running, produced, failed, stopped — never finished: it was
 * left waiting for a relaunch or a judge, and goes once it is old enough.
 */
const FINISHED_STATES: ReadonlySet<RunState> = new Set<RunState>(["judged", "reported", "cleaned"]);

const DAY_MS = 24 * 60 * 60 * 1000;

export interface PruneCandidate extends RunLocation {
  createdAt: string;
  state: RunState;
  archived: boolean;
  /** The run record and its temporary workspace together. */
  bytes: number;
}

/**
 * Local runs that are safe to drop: finished work the archive already holds a
 * copy of; runs that never finished, once older than `olderThanDays` or else
 * the automatic window; and finished unarchived runs older than
 * `olderThanDays` when that is given. A run something still drives is never
 * one. The archive itself is only read.
 */
export async function pruneCandidates(olderThanDays?: number, paths: PathsConfig = pathsConfig()): Promise<PruneCandidate[]> {
  const before = (days: number | undefined) => (createdAt: string) => days !== undefined && Date.parse(createdAt) < Date.now() - days * DAY_MS;
  const oldEnough = before(olderThanDays);
  const abandoned = before(olderThanDays ?? AUTO_PRUNE_MIN_AGE_DAYS);
  const candidates: PruneCandidate[] = [];
  for (const { runId, view } of await listRuns(paths)) {
    // A run in progress is never touched, whatever its state says.
    if (await runDriven(view)) continue;
    const archived = await archiveOf(paths.archiveRoot, runId) !== null;
    const finished = FINISHED_STATES.has(view.state);
    if (finished ? !archived && !oldEnough(view.createdAt) : !abandoned(view.createdAt)) continue;
    // A run record we cannot read is a run we do not delete.
    const location = await loadRunLocation(runId, paths).catch(() => null);
    if (!location) continue;
    const bytes = await treeSize(location.runDir) + await treeSize(location.tempDir);
    candidates.push({ ...location, createdAt: view.createdAt, state: view.state, archived, bytes });
  }
  return candidates;
}

/**
 * How old a run must be before `crucible run` prunes it. A recent run can
 * still be judged again, and judging needs its run record.
 */
export const AUTO_PRUNE_MIN_AGE_DAYS = 7;

/**
 * What `crucible run` sweeps up once it has archived: archived finished runs
 * and runs that never finished, older than the window, never the run that just
 * finished. Returns what went.
 */
export async function pruneOldRuns(currentRunId: string, paths: PathsConfig = pathsConfig()): Promise<{ count: number; bytes: number }> {
  const cutoff = Date.now() - AUTO_PRUNE_MIN_AGE_DAYS * DAY_MS;
  const old = (await pruneCandidates(undefined, paths))
    .filter((candidate) => candidate.runId !== currentRunId && Date.parse(candidate.createdAt) < cutoff);
  for (const candidate of old) await pruneRun(candidate);
  return { count: old.length, bytes: old.reduce((sum, candidate) => sum + candidate.bytes, 0) };
}

/** Remove one candidate whole: its temporary workspace first, then its run record. */
export async function pruneRun(candidate: PruneCandidate): Promise<void> {
  await cleanRun(candidate);
  await removeTree(candidate.runDir);
}

const UNITS = ["B", "KB", "MB", "GB", "TB"];

export function formatBytes(bytes: number): string {
  let size = bytes;
  let unit = 0;
  while (size >= 1024 && unit < UNITS.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? size : size.toFixed(1)} ${UNITS[unit]}`;
}
