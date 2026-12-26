import { join } from "node:path";
import { isArchiveEntryName } from "./check.js";
import { UserError } from "./errors.js";
import { isRunId } from "./run.js";
import { isDirectory, isFile, listDirs, readJsonSync } from "./scan-files.js";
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
  /** The experiment's name; "" when neither copy can be read. */
  name: string;
  /** When it was reported, or prepared if it never was; ISO, or "". */
  at: string;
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
  const matches = byId(ref, knownRuns(roots));
  if (matches.length === 1) return matches[0]!;
  if (matches.length === 0) throw new UserError(`No run ${ref}.`, { hint: "A run ID looks like ab-1c627201; any unique start of it works, such as 1c62. crucible list shows them." });
  throw new UserError(`${ref} matches ${matches.length} runs.`, { hint: `Give more of the ID: ${either(matches.slice(0, 6).map((run) => run.runId))}${matches.length > 6 ? ", …" : ""}.` });
}

/**
 * Every run `ref` could mean to someone reading: the one its ID names, else
 * those whose name contains all its words, newest first. Only commands that
 * read take a name; one that changes a run takes its ID, so a word can never
 * stop or delete the wrong one.
 */
export function searchRuns(ref: string, roots: StoreRoots = storeRoots()): FoundRun[] {
  const runs = knownRuns(roots);
  const ids = byId(ref, runs);
  if (ids.length > 0) return ids;
  const words = ref.toLowerCase().split(/\s+/).filter(Boolean);
  return [...runs.values()]
    .filter((run) => words.length > 0 && words.every((word) => run.name.toLowerCase().includes(word)))
    .sort((a, b) => b.at.localeCompare(a.at));
}

function byId(ref: string, runs: Map<string, FoundRun>): FoundRun[] {
  const wanted = ref.toLowerCase();
  const exact = runs.get(wanted);
  if (exact) return [exact];
  return [...runs.values()].filter(({ runId }) => runId.startsWith(wanted) || runId.startsWith(`ab-${wanted}`)).sort((a, b) => a.runId.localeCompare(b.runId));
}

/** The run `ref` names, which must still have its run record: what every command that drives a run needs. */
export function findRecord(ref: string, roots: StoreRoots = storeRoots()): string {
  return recordOf(findRun(ref, roots));
}

/** The run's ID, once it is sure the run record is still there. */
export function recordOf(found: FoundRun): string {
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

/** The newest reported run by name and time alone, which reads no archive entry whole. */
export function newestReport(roots: StoreRoots = storeRoots()): { runId: string; name: string; reportedAt: string } | null {
  const reported = [...knownRuns(roots).values()].filter((run) => run.entry !== null || (run.record !== null && isFile(join(run.record, "result.json"))));
  const newest = reported.reduce<FoundRun | null>((best, run) => !best || run.at > best.at ? run : best, null);
  return newest && { runId: newest.runId, name: newest.name, reportedAt: newest.at };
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
    const record = join(runsRoot, runId);
    if (!isDirectory(record)) continue;
    const config = readJsonSync(join(record, "resolved-config.json")) as { name?: unknown } | null;
    const state = readJsonSync(join(record, "state.json")) as { createdAt?: unknown } | null;
    runs.set(runId, { runId, name: text(config?.name), at: text(state?.createdAt), record, entry: null });
  }
  for (const name of listDirs(archiveRoot).filter(isArchiveEntryName)) {
    const result = readJsonSync(join(archiveRoot, name, "result.json")) as { runId?: unknown; name?: unknown; reportedAt?: unknown } | null;
    const runId = result?.runId;
    if (typeof runId !== "string" || !runId) continue;
    const known = runs.get(runId);
    runs.set(runId, { runId, name: text(result?.name) || known?.name || "", at: text(result?.reportedAt), record: known?.record ?? null, entry: join(archiveRoot, name) });
  }
  return runs;
}

const text = (value: unknown): string => typeof value === "string" ? value : "";
