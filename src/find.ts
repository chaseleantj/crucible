import { join } from "node:path";
import { isArchiveEntryName } from "./check.js";
import { UserError } from "./errors.js";
import { isRunId } from "./run.js";
import { isDirectory, listDirs, readJsonSync } from "./scan-files.js";
import { readArchive, storeRoots, type ArchivedExperiment, type StoreRoots } from "./store.js";
import type { RunResult } from "./types.js";
import { either } from "./term.js";

/**
 * One run as a person names it: its run record, if the runner still keeps it,
 * and its archive entry, if it was archived. Either may be gone, since a run
 * record is pruned a week after archiving and an archive entry can be deleted.
 */
export interface FoundRun {
  runId: string;
  /** The run directory, while it exists. */
  record: string | null;
  /** The archive entry's folder, once archived. */
  entry: string | null;
}

/**
 * The run `ref` names: a whole run ID, or any unique start of it, with or
 * without `ab-`, among the run records and the archive. Results archived by
 * hand before run IDs existed are named by their own IDs the same way. Throws,
 * with the candidates, when it names none or several.
 */
export function findRun(ref: string, roots: StoreRoots = storeRoots()): FoundRun {
  const runs = knownRuns(roots);
  const wanted = ref.toLowerCase();
  const exact = runs.get(wanted);
  if (exact) return exact;
  const matches = [...runs.keys()].filter((runId) => runId.startsWith(wanted) || runId.startsWith(`ab-${wanted}`)).sort();
  if (matches.length === 1) return runs.get(matches[0]!)!;
  if (matches.length === 0) throw new UserError(`No run ${ref}.`, { hint: "A run ID looks like ab-1c627201; any unique start of it works, such as 1c62. crucible list shows them." });
  throw new UserError(`${ref} matches ${matches.length} runs.`, { hint: `Give more of the ID: ${either(matches.slice(0, 6))}${matches.length > 6 ? ", …" : ""}.` });
}

/** The run `ref` names, which must still have its run record: what every command that drives a run needs. */
export function findRecord(ref: string, roots: StoreRoots = storeRoots()): string {
  const found = findRun(ref, roots);
  if (found.record) return found.runId;
  throw new UserError(`${found.runId}'s run record was pruned; only its archived copy is left.`, {
    hint: `crucible result ${found.runId} and crucible show ${found.runId} read the archive.`,
  });
}

/**
 * The newest reported run, from the archive or a run record, by when it was
 * reported: what `result` and `show` mean with no run named.
 */
export function newestResult(roots: StoreRoots = storeRoots()): FoundRun {
  let newest: { found: FoundRun; at: string } | null = null;
  for (const found of knownRuns(roots).values()) {
    const result = readResult(found);
    if (result && (!newest || result.reportedAt > newest.at)) newest = { found, at: result.reportedAt };
  }
  if (!newest) throw new UserError("No run has a result yet.", { hint: "crucible list shows the runs there are." });
  return newest.found;
}

/** Every reported run's result, once each, from the archive or its run record, oldest first. */
export function reportedResults(roots: StoreRoots = storeRoots()): RunResult[] {
  return [...knownRuns(roots).values()]
    .map(readResult)
    .filter((result): result is RunResult => result !== null)
    .sort((a, b) => a.reportedAt.localeCompare(b.reportedAt));
}

/** The run's result: the archived copy when there is one, since a refresh updates it, else the run record's. */
export function readResult(found: FoundRun): RunResult | null {
  return entryOf(found)?.result ?? (found.record ? readJsonSync(join(found.record, "result.json")) as RunResult | null : null);
}

/** The run's archive entry, read whole, or null when it was never archived or its result is unreadable. */
export function entryOf(found: FoundRun): ArchivedExperiment | null {
  if (!found.entry) return null;
  const entry = readArchive(found.entry);
  return entry.result ? entry : null;
}

/**
 * Every run ID the runner or the archive knows, with where each lives. Archive
 * entries are matched by the run ID in their result.json alone, so a lookup
 * never reads the whole archive.
 */
function knownRuns({ archiveRoot, runsRoot }: StoreRoots): Map<string, FoundRun> {
  const runs = new Map<string, FoundRun>();
  for (const runId of listDirs(runsRoot).filter(isRunId)) {
    if (isDirectory(join(runsRoot, runId))) runs.set(runId, { runId, record: join(runsRoot, runId), entry: null });
  }
  for (const name of listDirs(archiveRoot).filter(isArchiveEntryName)) {
    const result = readJsonSync(join(archiveRoot, name, "result.json")) as { runId?: unknown } | null;
    const runId = result?.runId;
    if (typeof runId !== "string" || !runId) continue;
    const known = runs.get(runId);
    runs.set(runId, { runId, record: known?.record ?? null, entry: join(archiveRoot, name) });
  }
  return runs;
}
