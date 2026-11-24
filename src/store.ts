// The A/B tests on disk, read from two places. The archive holds results:
// `crucible archive` writes a result.json per run, the verdict with the arms
// revealed. The run records say what is happening right now: a run still
// producing or judging, and one that finished without ever being archived.
// The CLI lists, finds, and deletes runs through here.
//
// Everything here is synchronous: a command reads one snapshot.
import { chmodSync, lstatSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { entryIssues, isArchiveEntryName, previewIssues, resultIssues } from "./check.js";
import { UserError } from "./errors.js";
import { agentActive, runActive } from "./health.js";
import { agentScratch, pathsConfig } from "./paths.js";
import { containedFile, isDirectory, isFile, isWithin, listDirectFiles, listDirs, listFilesDeep, readJsonSync, readText } from "./scan-files.js";
import type { ExperimentConfig, RunResult, RunState, RunView } from "./types.js";
import { isMarkdown, isViewableArtifact } from "./artifact-view.js";


export interface StoreRoots {
  /** Where `crucible archive` writes entries. */
  archiveRoot: string;
  /** Where the runner keeps its run records. */
  runsRoot: string;
}

/**
 * The roots the CLI uses, resolved the same way: the CRUCIBLE_*_ROOT variables,
 * then the config file, then the defaults.
 */
export function storeRoots(environment: NodeJS.ProcessEnv = process.env): StoreRoots {
  const { archiveRoot, runRoot } = pathsConfig(environment);
  return { archiveRoot, runsRoot: runRoot };
}

export interface ArchivedExperiment {
  /** The entry's folder name. */
  name: string;
  path: string;
  /** The folder's modification time, ISO; "" when it cannot be read. */
  archivedAt: string;
  /** report.html, else a hand-written REPORT.md or report.md. */
  report: string | null;
  /** Null for a legacy, missing, or untrustworthy result.json; `issues` says why. */
  result: RunResult | null;
  issues: string[];
  /** Arm label to the file that best stands for its output. */
  outputs: Record<string, string | null>;
  /**
   * Arm label to every HTML page and SVG in its output folder, relative to it, at
   * any depth: the page `outputs` names first, then the rest by path.
   */
  pages: Record<string, string[]>;
}

export interface LiveRun {
  runId: string;
  /** No agent is at work in it, so its record can be removed. */
  deletable: boolean;
  path: string;
  name: string;
  labels: string[];
  state: string;
  phase: string;
  startedAt: string;
  updatedAt: string;
}

export interface LiveRuns {
  inFlight: LiveRun[];
  unfinished: LiveRun[];
}

export interface ExperimentsScan {
  root: string;
  live: LiveRuns;
  /** Every archived run with a result, newest report first. */
  results: Array<ArchivedExperiment & { result: RunResult }>;
  /** Entries with no trustworthy result.json, newest folder first. */
  reportsOnly: ArchivedExperiment[];
}

/**
 * The runner's states, in the words a reader shows. A run is judging only
 * while a judge is at work; a produced run without one is waiting for
 * `crucible judge`, like a judged run waits for `crucible report`. A run still
 * marked running with no agent at work was interrupted.
 */
const PHASES: Partial<Record<RunState, string>> = {
  prepared: "prepared, not started",
  running: "producing",
  produced: "produced, not judged",
  judged: "judged, not reported",
  reported: "finished, not archived",
  stopped: "stopped",
};
const JUDGING = "judging";
const INTERRUPTED = "interrupted";

export function scanExperiments({ archiveRoot, runsRoot }: StoreRoots): ExperimentsScan {
  const root = resolve(archiveRoot);
  const tests = listDirs(root).filter(isArchiveEntryName).map((name) => readArchive(join(root, name), name));
  const readable = tests.filter((test): test is ArchivedExperiment & { result: RunResult } => test.result !== null);
  return {
    root,
    live: scanRuns(runsRoot, new Set(readable.map((test) => test.result.runId))),
    results: readable.sort((a, b) => b.result.reportedAt.localeCompare(a.result.reportedAt)),
    // Archived by hand, before result.json existed, or with a result this
    // reader cannot trust: a README to open and nothing to compare.
    reportsOnly: tests.filter((test) => test.result === null).sort((a, b) => b.archivedAt.localeCompare(a.archivedAt)),
  };
}

/** One archived run, read from its folder: the verdict, the arms' captures, and their outputs. */
export function readArchive(dir: string, name = basename(dir)): ArchivedExperiment {
  const raw = readText(join(dir, "result.json"));
  let result: RunResult | null = null;
  const issues: string[] = [];
  if (raw !== null) {
    try {
      const saved = JSON.parse(raw) as unknown;
      issues.push(...resultIssues(saved));
      // Older hand-written comparisons keep their report without inventing
      // the runner's scores, arms, or timestamps.
      result = (saved as { legacy?: unknown } | null)?.legacy === true || issues.length ? null : saved as RunResult;
    } catch {
      issues.push("result.json is not valid JSON");
    }
  }
  if (result) issues.push(...previewIssues(dir, result));
  const outputs = archivedOutputs(dir, result);
  return {
    name,
    path: dir,
    archivedAt: mtime(dir),
    report: existing(dir, "report.html") ?? existing(dir, "REPORT.md") ?? existing(dir, "report.md"),
    result,
    issues,
    outputs,
    pages: Object.fromEntries(Object.entries(outputs).map(([label, output]) => [label, artifactPages(join(dir, "outputs", label), output)])),
  };
}

/**
 * Outputs are stored under their revealed arm label. Captured artifacts name
 * the intended page; otherwise prefer an HTML entry point, then an SVG, then prose.
 */
function archivedOutputs(dir: string, result: RunResult | null): Record<string, string | null> {
  const root = join(dir, "outputs");
  const labels = [...new Set([...(result?.arms.map((arm) => arm.label) ?? []), ...listDirs(root)])];
  return Object.fromEntries(labels.map((label) => [label, armOutput(join(root, label), result?.shots?.arms?.[label])]));
}

/**
 * The file in one arm's output folder that best stands for it, as an absolute
 * path: a page its captures name, else an index.html, another HTML page, an
 * SVG, then prose. `captures` is the arm's entry in the shot index.
 */
export function armOutput(folder: string, captures: unknown): string | null {
  const files = listDirectFiles(folder);
  // An artifact may carry the fragment of the slide it shows.
  const captured = Array.isArray(captures)
    ? captures.map((shot: { artifact?: unknown; page?: unknown } | null) => shot?.artifact ?? shot?.page)
      .filter((file): file is string => typeof file === "string").map((file) => file.split(/[?#]/)[0]!)
    : [];
  const html = files.filter((file) => /\.html?$/i.test(file));
  const svg = files.filter((file) => /\.svg$/i.test(file));
  const markdown = files.filter(isMarkdown);
  // Drafts and notes often accompany the deliverable; prefer them only when
  // the folder has no other document.
  const aside = (file: string) => Number(/^(draft|notes|readme)\.md$/i.test(file));
  markdown.sort((a, b) => aside(a) - aside(b));
  const candidates = [...captured.filter(isViewableArtifact), ...html.filter((file) => /^index\.html?$/i.test(file)), ...html, ...svg, ...markdown];
  return candidates.map((file) => containedFile(folder, file)).find(Boolean) ?? null;
}

/** The pages in one arm's output folder that really are in it, its chosen output first. */
export function artifactPages(folder: string, output: string | null): string[] {
  const pages = listFilesDeep(folder).filter((file) => isViewableArtifact(file) && containedFile(folder, file));
  const first = output ? relative(folder, output) : null;
  return first && pages.includes(first) ? [first, ...pages.filter((page) => page !== first)] : pages;
}

/**
 * The run records, split into what is happening now and what was left behind.
 * A reported run that has been archived is already a result and is not listed
 * again; one that has not is unfinished work, along with every run that
 * stopped or failed and was never cleaned.
 */
export function scanRuns(runsRoot: string, archivedRunIds: Set<string> = new Set()): LiveRuns {
  const runs = listDirs(runsRoot)
    .map((id) => readRun(join(runsRoot, id), id))
    .filter((run): run is LiveRun => run !== null && run.state !== "cleaned" && !archivedRunIds.has(run.runId))
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.runId.localeCompare(a.runId));
  return { inFlight: runs.filter(inFlight), unfinished: runs.filter((run) => !inFlight(run)) };
}

/** Still moving on its own: some agent is at work. */
const inFlight = (run: LiveRun) => !run.deletable;

/** A run record without its state or config is not a run yet, or no longer one. */
function readRun(dir: string, runId: string): LiveRun | null {
  const state = readJsonSync(join(dir, "state.json")) as RunView | null;
  const config = readJsonSync(join(dir, "resolved-config.json")) as ExperimentConfig | null;
  if (!state || !config || typeof config.name !== "string" || !Array.isArray(config.arms) ||
      !config.arms.every((arm) => arm && typeof arm.label === "string") ||
      typeof state.state !== "string" || typeof state.updatedAt !== "string" ||
      !state.producers || typeof state.producers !== "object" ||
      !Object.values(state.producers).every((agent) => agent && typeof agent.state === "string") ||
      // A run whose experiment set `judge: none` has no judge block, and is still a run.
      !config.producer || config.judge === undefined) return null;
  const active = runActive(state);
  const judging = state.judge !== undefined && agentActive(state.judge, state.state);
  return {
    runId,
    deletable: !active,
    path: dir,
    name: config.name,
    labels: config.arms.map((arm) => arm.label),
    state: state.state,
    // Older records carry states this runner no longer writes; they read as
    // failures, which is what every one of them was.
    phase: judging ? JUDGING : state.state === "running" && !active ? INTERRUPTED : PHASES[state.state] ?? "failed",
    // Records from before createdAt existed keep a stable position by using
    // their first available timestamp.
    startedAt: state.createdAt ?? state.updatedAt,
    updatedAt: state.updatedAt,
  };
}

/**
 * Every problem `crucible check` reports for one archive folder or one entry in
 * it: the entry rules, and anything that keeps a reader from trusting its
 * result. Each message is prefixed with its entry's path. A target that is
 * not a folder is a problem in itself, not an empty archive.
 */
export function checkArchive(target: string): { entries: number; problems: string[] } {
  const root = resolve(target);
  if (!isDirectory(root)) return { entries: 0, problems: [`${root}: ${isFile(root) ? "not a folder" : "does not exist"}`] };
  const entries = isFile(join(root, "result.json")) || isFile(join(root, "report.html"))
    ? [root]
    : listDirs(root).filter(isArchiveEntryName).map((name) => join(root, name));
  const problems = entries.flatMap((entry) => [...new Set([...entryIssues(entry), ...readArchive(entry).issues])].map((issue) => `${entry}: ${issue}`));
  return { entries: entries.length, problems };
}

/**
 * Delete archive entries and idle run records, named by absolute path, never
 * anything else. Deleting an archived run also deletes its run record, and is
 * refused while that run still has an agent at work. The whole selection is
 * checked before anything is removed, and no path is followed through a link.
 */
export function deleteEntries(given: StoreRoots, paths: string[]): string[] {
  const [outcome] = deleteEach(given, [paths]);
  if ("error" in outcome!) throw outcome.error;
  return outcome!.deleted;
}

/** One selection's fate: what was deleted (or, in a dry run, would be), or why none of it was. */
export type DeleteOutcome = { deleted: string[] } | { error: DeleteError };

/**
 * Several selections, each deleted as deleteEntries deletes one: all of it or
 * none of it, so one selection's refusal leaves the others to go ahead. The
 * store is read once for all of them. A dry run removes nothing and says what
 * each selection would take with it, run records included.
 */
export function deleteEach(given: StoreRoots, selections: string[][], { dryRun = false } = {}): DeleteOutcome[] {
  const store = readForDelete(given);
  return selections.map((paths) => {
    try {
      return { deleted: deleteSelection(store, paths, dryRun) };
    } catch (error) {
      if (error instanceof DeleteError) return { error };
      throw error;
    }
  });
}

interface DeletableStore {
  roots: string[];
  archives: ArchivedExperiment[];
  records: LiveRun[];
  allowed: Set<string>;
  /** Removed by an earlier selection in the same call: two archived copies of one run share its record. */
  gone: Set<string>;
}

function readForDelete(given: StoreRoots): DeletableStore {
  // Resolved once, so the scan's paths and the containment checks agree.
  const archiveRoot = resolve(given.archiveRoot);
  const runsRoot = resolve(given.runsRoot);
  const scan = scanExperiments({ archiveRoot, runsRoot });
  const archives = [...scan.results, ...scan.reportsOnly];
  const all = scanRuns(runsRoot);
  const records = [...all.inFlight, ...all.unfinished];
  const allowed = new Set([...archives.map((archive) => archive.path), ...records.filter((run) => run.deletable).map((run) => run.path)]);
  return { roots: [archiveRoot, runsRoot], archives, records, allowed, gone: new Set() };
}

function deleteSelection({ roots, archives, records, allowed, gone }: DeletableStore, paths: string[], dryRun: boolean): string[] {
  if (paths.length === 0 || paths.some((target) => typeof target !== "string" || !target.startsWith(sep))) {
    throw new DeleteError("invalid", "Choose at least one archive entry or run record, by absolute path.");
  }
  const targets = [...new Set(paths)];
  const busy = records.find((run) => !run.deletable && targets.includes(run.path));
  if (busy) throw new DeleteError("active", `This run still has an agent at work: ${busy.path}`);
  for (const archive of archives) {
    if (!targets.includes(archive.path) || !archive.result) continue;
    const record = records.find((run) => run.runId === archive.result!.runId);
    if (record && !record.deletable) throw new DeleteError("active", "This experiment still has active workers. Stop them before deleting it.");
    if (record && !targets.includes(record.path) && !gone.has(record.path)) targets.push(record.path);
  }
  for (const target of targets) {
    const root = roots.find((base) => isWithin(base, target));
    if (!allowed.has(target) || !root) throw new DeleteError("unavailable", `Not an archive entry or idle run record: ${target}`);
    let current = root;
    for (const part of relative(root, target).split(sep)) {
      current = join(current, part);
      if (isLink(current)) throw new DeleteError("link", `Refusing to delete through a symbolic link: ${target}`);
    }
  }
  // A run record's temporary workspace goes with it: it holds the arms' work
  // and the frozen inputs, and nothing else would ever remove it.
  const workspaces = targets.flatMap((target) => isWithin(roots[1]!, target) ? runWorkspace(target) : []);
  if (dryRun) return [...targets, ...workspaces];
  const deleted: string[] = [];
  try {
    for (const workspace of workspaces) {
      removeWorkspace(workspace);
      deleted.push(workspace);
    }
    // rm unlinks links inside an entry; it never follows them.
    for (const target of targets) {
      rmSync(target, { recursive: true });
      deleted.push(target);
      gone.add(target);
    }
  } catch (error) {
    throw new DeleteError("partial", `Deleted ${deleted.length} of ${targets.length} selected items. ${(error as Error).message}`);
  }
  return deleted;
}

/**
 * The temporary workspace a run record names, when it is still there: a real
 * folder named after the run, so a damaged record cannot aim the delete
 * anywhere else.
 */
function runWorkspace(runDir: string): string[] {
  const record = readJsonSync(join(runDir, "run.json"));
  const tempDir = record && typeof record === "object" ? (record as { tempDir?: unknown }).tempDir : undefined;
  if (typeof tempDir !== "string" || !tempDir.startsWith(sep) || basename(tempDir) !== basename(runDir)) return [];
  try {
    return lstatSync(tempDir).isDirectory() ? [tempDir] : [];
  } catch {
    return [];
  }
}

/**
 * Removes a workspace whose frozen folders were made read-only, never
 * following a link, with each agent's scratch folder under /tmp (Cursor keeps
 * its chats there).
 */
function removeWorkspace(root: string): void {
  const writable = (directory: string) => {
    chmodSync(directory, 0o700);
    for (const entry of readdirSync(directory, { withFileTypes: true })) if (entry.isDirectory() && !entry.isSymbolicLink()) writable(join(directory, entry.name));
  };
  const agents = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory() && AGENT_ID.test(entry.name)).map((entry) => entry.name);
  writable(root);
  rmSync(root, { recursive: true, force: true });
  for (const id of agents) rmSync(agentScratch(id), { recursive: true, force: true });
}

/** A producer's or judge's folder in a run workspace. */
const AGENT_ID = /^[pj]-[0-9a-f]+$/;

/** Whether a path is a symbolic link; one that vanished since the scan is no longer there to delete. */
function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new DeleteError("unavailable", `No longer there: ${path}`);
    throw error;
  }
}

/** Why a deletion was refused; `reason` lets a caller map it to its own responses. */
export class DeleteError extends UserError {
  constructor(readonly reason: "invalid" | "active" | "unavailable" | "link" | "partial", message: string) {
    super(message);
    this.name = "DeleteError";
  }
}

function mtime(dir: string): string {
  try {
    return statSync(dir).mtime.toISOString();
  } catch {
    return "";
  }
}

function existing(dir: string, file: string): string | null {
  const full = join(dir, file);
  return isFile(full) ? full : null;
}
