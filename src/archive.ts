import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, stat } from "node:fs/promises";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { changedPaths, withholdNonArmFiles } from "./baseline.js";
import { copyTree, isTreeNoise, listFiles, removeTree, writePrivateFile } from "./files.js";
import { readOptionalJson, writeJson } from "./json.js";
import { describeOutcome } from "./html.js";
import { isJudged } from "./verdict.js";
import { entryIssues, isArchiveEntryName, readmeIssue } from "./check.js";
import { UserError } from "./errors.js";
import { pathsConfig } from "./paths.js";
import { readRunState } from "./state.js";
import type { ResolvedRun, RunResult } from "./types.js";
import { archiveReportAssets } from "./report-assets.js";
import { contentType } from "./serve.js";
import { slug } from "./slug.js";
import { isViewableArtifact } from "./artifact-view.js";

/** Publish a small reading copy. Reproducibility records remain in runDir. */
export async function archiveRun(run: ResolvedRun, destinationRoot = pathsConfig().archiveRoot, buildDirectory?: string): Promise<string> {
  const state = await readRunState(run.runDir);
  if (state.state !== "reported" && state.state !== "cleaned") {
    throw new UserError(`Run must be reported before archiving; current state is ${state.state}`);
  }
  const result = await readOptionalJson<RunResult>(join(run.runDir, "result.json"));
  if (!result) throw new UserError("This run has no result.json; run crucible report again");
  const existing = await archiveOf(destinationRoot, run.runId);
  if (!existing && state.state === "cleaned") {
    throw new UserError("The outputs were removed by crucible clean; archive a run before cleaning it");
  }
  await mkdir(destinationRoot, { recursive: true });
  const destination = existing ?? join(destinationRoot, await freeName(destinationRoot, slug(run.config.name)));
  const stage = await mkdtemp(join(destinationRoot, ".archive-"));
  try {
    for (const [producerId, label] of Object.entries(run.assignment.arms)) {
      const workspace = join(run.tempDir, producerId, "source");
      const previous = existing ? join(existing, "outputs", label) : null;
      if (await isDirectory(workspace) && buildDirectory) {
        const build = inside(workspace, buildDirectory);
        if (!await isDirectory(build)) throw new UserError(`Build directory is missing: ${build}`);
        if (!(await realpath(build)).startsWith(await realpath(workspace) + sep)) {
          throw new UserError(`Build directory leaves its workspace: ${buildDirectory}`);
        }
        const captured = capturedPages(result, label);
        const pages = captured.length ? captured : (await listFiles(build)).filter((path) => /\.html?$/i.test(path)).map(required);
        if (!pages.length) throw new UserError(`Build directory has no final HTML pages: ${build}`);
        await copyArtifacts(build, join(stage, "outputs", label), pages);
      } else if (await isDirectory(workspace)) {
        const scratch = await mkdtemp(join(tmpdir(), "crucible-curate-"));
        try {
          await copyTree(workspace, scratch);
          await withholdNonArmFiles(run.runDir, producerId, scratch);
          const pages = finalArtifacts(result, label, await changedPaths(run, producerId));
          await copyArtifacts(scratch, join(stage, "outputs", label), pages);
        } finally { await removeTree(scratch); }
      } else if (previous && await isDirectory(previous)) {
        const pages = finalArtifacts(result, label, await listFiles(previous));
        await copyArtifacts(previous, join(stage, "outputs", label), pages);
      } else if (!existing) {
        throw new UserError(`Producer workspace is missing: ${workspace}`);
      }
    }
    const archived = structuredClone(result);
    let report = await readFile(join(run.runDir, "report.html"), "utf8");
    for (const [source, target] of await archiveReportAssets(run.runDir, stage)) {
      report = report.replaceAll(source, target);
    }
    for (const shots of Object.values(archived.shots?.arms ?? {})) {
      for (const shot of shots) {
        for (const viewport of ["desktop", "phone"] as const) {
          const source = shot[viewport];
          if (!source) continue;
          if (!source.startsWith("shots/")) throw new UserError(`Unexpected capture path: ${source}`);
          const path = inside(run.runDir, source);
          const target = `dependencies/${source}`;
          await mkdir(dirname(join(stage, target)), { recursive: true });
          await copyFile(path, join(stage, target));
          shot[viewport] = target;
          report = report.replaceAll(source, target);
        }
      }
    }
    await writeJson(join(stage, "result.json"), archived);
    await writePrivateFile(join(stage, "report.html"), report);
    const note = existing ? await readFile(join(existing, "README.md"), "utf8").catch(() => null) : null;
    const text = readme(result, note);
    await writePrivateFile(join(stage, "README.md"), text);
    // Notes a reader wrote can push the README past its limit. Refusing the
    // refresh would strand the new result, and trimming would lose the notes,
    // so the length is reported and left to the reader.
    const long = readmeIssue(text);
    if (long) process.stderr.write(`Warning: ${long}. The notes around the result were kept; trim them, then run crucible check.\n`);
    const problems = entryIssues(stage).filter((problem) => problem !== long);
    if (problems.length) throw new UserError(problems.join("\n"));
    if (existing) {
      const backup = `${stage}-previous`;
      await rename(existing, backup);
      try { await rename(stage, destination); }
      catch (error) { await rename(backup, existing); throw error; }
      await removeTree(backup);
    } else {
      await rename(stage, destination);
    }
    return destination;
  } finally { await removeTree(stage); }
}

/** A capture limit must not discard an unjudged arm's other deliverables. */
/**
 * A file the archive keeps. An index's artifact field names a file, which must
 * exist. A page is a display label or a route; it is kept only when it happens
 * to name a file, as indexes written before the artifact field did.
 */
interface FinalPage {
  path: string;
  required: boolean;
}

const required = (path: string): FinalPage => ({ path, required: true });

function capturedPages(result: RunResult, label: string): FinalPage[] {
  return (result.shots?.arms[label] ?? []).map((shot) => shot.artifact ? required(shot.artifact) : { path: shot.page, required: false });
}

function finalArtifacts(result: RunResult, label: string, files: string[]): FinalPage[] {
  const captured = capturedPages(result, label);
  if (isJudged(result) && captured.length > 0) return captured;
  const outputs = files.filter((path) => isViewableArtifact(path) || /\.(py|ts|tsx|jsx|js|mjs|sh|go|rs|c|cpp|h|java|rb|sql)$/i.test(path));
  return [...captured, ...outputs.filter((path) => !captured.some((page) => page.path === path)).map(required)];
}

/** Only explicit local references travel with the final pages; no source-tree copy. */
async function copyArtifacts(source: string, destination: string, pages: FinalPage[]): Promise<void> {
  const visited = new Set<string>();
  const root = resolve(source) + sep;
  const realRoot = await realpath(source) + sep;
  /** Bare module specifiers resolve through the page's import map; the map travels down to every module the page reaches. */
  async function copy(path: string, finalPage = false, importMap: ImportMap = new Map(), page = path): Promise<void> {
    const absolute = inside(source, path);
    const key = relative(source, absolute);
    if (!finalPage && (isTreeNoise(key) || key.split(sep).some((part) => part.startsWith(".")))) return;
    const script = /\.m?js$/i.test(key);
    const html = /\.html?$/i.test(key);
    if (html) page = key;
    // The same script can load different files when two pages use it.
    const visit = script ? page + "\0" + key : key;
    if (visited.has(visit) || !(await stat(absolute).catch(() => null))?.isFile()) return;
    if (!(await realpath(absolute)).startsWith(realRoot)) {
      throw new UserError(`Artifact link leaves its folder: ${path}`);
    }
    visited.add(visit);
    await mkdir(dirname(join(destination, key)), { recursive: true });
    await copyFile(absolute, join(destination, key));
    if (![".html", ".htm", ".md", ".markdown", ".css", ".js", ".mjs", ".svg"].includes(extname(key).toLowerCase())) return;
    const text = await readFile(absolute, "utf8");
    if (finalPage && html && (/(?:src|poster)\s*=\s*["']\/(?!\/)|<link\b[^>]*href\s*=\s*["']\/(?!\/)|<script\b[^>]*src\s*=\s*["'][^"']*\.(?:ts|tsx|jsx)(?:[?"'])/i.test(text))) {
      throw new UserError(`Final page ${key} needs a build or root-relative runtime assets. Build with relative asset URLs, then archive with --build-dir <directory>; the raw run remains available.`);
    }
    if (html) importMap = readImportMap(text, dirname(absolute));
    const pageDir = dirname(resolve(source, page));
    for (const { reference, moduleRelative, suffix } of runtimeReferences(text, script || html)) {
      const target = reference.split(/[?#]/)[0]!;
      if (!target || target.includes("\u0000")) continue;
      const base = script && !moduleRelative ? pageDir : dirname(absolute);
      const mapped = moduleRelative ? mapImport(importMap, target) : null;
      const candidate = mapped ?? resolve(base, target);
      if (!candidate.startsWith(root)) continue;
      if (!suffix) {
        await copy(relative(source, candidate), false, importMap, page);
        continue;
      }
      // Never expand a computed filename over the whole project or a subtree.
      const directory = target.endsWith("/") ? candidate : dirname(candidate);
      if (directory === base || !directory.startsWith(root) || !await isDirectory(directory)) continue;
      if (!(await realpath(directory)).startsWith(realRoot)) throw new UserError(`Asset directory leaves its folder: ${target}`);
      for (const file of await readdir(directory, { withFileTypes: true })) {
        if (!file.isFile() || !file.name.endsWith(suffix)) continue;
        const path = join(directory, file.name);
        if (path.startsWith(candidate)) await copy(relative(source, path), false, importMap, page);
      }
    }
  }
  for (const page of pages) {
    if (/^(?:[a-z][\w+.-]*:|\/)/i.test(page.path)) continue;
    const artifact = page.path.split(/[?#]/)[0]!;
    // A label is not a path, so one that reads like a path out of the folder is skipped, not refused.
    if (!page.required && !resolve(source, artifact).startsWith(resolve(source) + sep)) continue;
    const exists = !!artifact && !!(await stat(inside(source, artifact)).catch(() => null))?.isFile();
    if (!exists && !page.required) continue;
    if (!exists) {
      throw new UserError(`Selected final artifact is missing: ${page.path}. Set the screenshot index artifact field to the actual file relative to its output folder, then run crucible report and archive again.`);
    }
    await copy(artifact, true);
  }
}

interface Reference {
  reference: string;
  moduleRelative: boolean;
  suffix?: string;
}

export function localReferences(text: string): string[] {
  return [...runtimeReferences(text, false)].map(({ reference }) => reference);
}

function* runtimeReferences(text: string, scripts: boolean): Generator<Reference> {
  const local = (url: string) => url && !/^(?:[a-z][\w+.-]*:|\/|#)/i.test(url);
  // Ordinary URLs in scripts are relative to the document. Imports and
  // new URL(..., import.meta.url) resolve beside the script instead.
  const modules = new Set<number>();
  if (scripts) {
    for (const match of text.matchAll(/\b(?:from|import\s*\(?|new\s+URL\s*\()\s*["'`]/g)) {
      const index = match.index + match[0].length - 1;
      if (match[0].startsWith("new") && !/^[^;\n]*?,\s*import\.meta\.url\s*\)/.test(text.slice(index))) continue;
      modules.add(index);
    }
  }
  // Scan quote kinds separately so an apostrophe in prose cannot swallow later attributes.
  const patterns = [/"([^"\n]*)"/g, /'([^'\n]*)'/g, /url\(\s*([^\s)'"]+)\s*\)/g, /\]\(([^\s)]+)\)/g];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const reference = match[1]!;
      if (!local(reference)) continue;
      yield { reference, moduleRelative: modules.has(match.index) };
    }
  }
  for (const [, , candidates] of text.matchAll(/\b(?:image)?srcset\s*=\s*(["'])(.*?)\1/gis)) {
    // A URL may contain a comma (especially a data: URL). A trailing
    // comma ends a URL alone, otherwise skip its width or density descriptor.
    for (const [, url] of candidates!.matchAll(/(\S+)(?:(?<!,)\s+[^,]*)?,?/g)) {
      const reference = url!.replace(/,+$/, "");
      if (local(reference)) yield { reference, moduleRelative: false };
    }
  }
  if (!scripts) return;
  // A named directory and a literal extension bound the possible files in
  // "views/" + name + ".js" or `images/${name}.webp`. No producer code runs.
  const dynamic = [
    /["']([\w./-]+\/[\w.-]*)["']\s*\+[^;\n]+?\+\s*["']([\w.-]*\.\w+)["']/g,
    /`([\w./-]+\/[\w.-]*)\$\{[^`\n]+\}([\w.-]*\.\w+)`/g,
  ];
  for (const pattern of dynamic) {
    for (const match of text.matchAll(pattern)) {
      const reference = match[1]!, suffix = match[2]!;
      if (!local(reference) || !/[\w-]\/[^/]*$/.test(reference)) continue;
      const type = contentType("asset" + suffix);
      if (/^(?:image|video|audio|font|model)\/|^text\/(?:javascript|css)/.test(type)) {
        yield { reference, moduleRelative: modules.has(match.index), suffix };
      }
    }
  }
}

/** Import-map specifier (exact, or a prefix ending in "/") to the absolute local path it maps to. */
type ImportMap = Map<string, string>;

function readImportMap(html: string, base: string): ImportMap {
  const map: ImportMap = new Map();
  for (const [, body] of html.matchAll(/<script\b[^>]*\btype\s*=\s*["']importmap["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    let imports: unknown;
    try { imports = (JSON.parse(body!) as { imports?: unknown }).imports; } catch { continue; }
    if (!imports || typeof imports !== "object") continue;
    for (const [specifier, address] of Object.entries(imports as Record<string, unknown>)) {
      // Only addresses that stay local can name archived files; URLs and root-relative paths are left as they are.
      if (typeof address !== "string" || /^(?:[a-z][\w+.-]*:|\/)/i.test(address)) continue;
      if (specifier.endsWith("/") !== address.endsWith("/")) continue;
      map.set(specifier, resolve(base, address));
    }
  }
  return map;
}

/** The import-map resolution rule: an exact entry wins, then the longest matching prefix entry. */
function mapImport(map: ImportMap, specifier: string): string | null {
  const exact = map.get(specifier);
  if (exact !== undefined) return exact;
  let best: [string, string] | null = null;
  for (const [prefix, target] of map) {
    if (!prefix.endsWith("/") || !specifier.startsWith(prefix)) continue;
    if (!best || prefix.length > best[0].length) best = [prefix, target];
  }
  return best ? join(best[1], specifier.slice(best[0].length)) : null;
}

function inside(root: string, path: string): string {
  const absolute = resolve(root, path);
  if (!absolute.startsWith(resolve(root) + sep)) throw new UserError(`Artifact path leaves its folder: ${path}`);
  return absolute;
}

const FACTS = ["<!-- crucible:result -->", "<!-- /crucible:result -->"] as const;
const words = (text: string) => text.trim().split(/\s+/u).filter(Boolean);

/**
 * The entry's README. A fresh one is a short generated note; an existing one
 * is the reader's, so only the generated result block between its markers
 * changes, and a README without markers keeps its text and gains the block.
 */
function readme(result: RunResult, previous: string | null): string {
  const outcome = isJudged(result)
    ? `${describeOutcome(result)}: ${result.arms.map(({ label }) => `${label} ${result.totals[label]!.toFixed(2)}`).join(", ")} weighted. Judge confidence ${Math.round(result.confidence * 100)}%.`
    : `${describeOutcome(result)}: ${result.arms.map(({ label }) => label).join(", ")} produced without a verdict; the captures show what each arm made.`;
  const facts = `${FACTS[0]}\n${outcome}\n${FACTS[1]}`;
  if (previous !== null) {
    const [start, end] = FACTS;
    if (!(previous.includes(start) && previous.indexOf(end) > previous.indexOf(start))) return `${previous.trimEnd()}\n\n${facts}\n`;
    const from = previous.indexOf(start) + start.length;
    return `${previous.slice(0, from)}\n${outcome}\n${previous.slice(previous.indexOf(end, from))}`;
  }
  // Full task, score details and warnings belong in result.json and report.html.
  const task = words(result.task);
  return [
    `# ${words(result.name).slice(0, 16).join(" ")}`,
    "", `Run ${result.runId}, ${result.reportedAt.slice(0, 10)}.`, "",
    `Question: ${task.slice(0, 45).join(" ")}${task.length > 45 ? " …" : ""}`,
    "", facts, "",
    isJudged(result)
      ? "One run per arm: evidence, not proof. report.html has the full comparison."
      : "One run per arm, and nothing ranks them. report.html shows what each made and cost.",
    "",
  ].join("\n");
}

async function isDirectory(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null))?.isDirectory() ?? false;
}

export async function archiveOf(root: string, runId: string): Promise<string | null> {
  for (const entry of (await readdir(root).catch(() => [] as string[])).sort()) {
    if (!isArchiveEntryName(entry)) continue;
    const destination = join(root, entry);
    const result = await readOptionalJson<RunResult>(join(destination, "result.json")).catch(() => undefined);
    if (result?.runId === runId) return destination;
  }
  return null;
}

async function freeName(root: string, base: string): Promise<string> {
  const taken = new Set(await readdir(root).catch(() => [] as string[]));
  if (!taken.has(base)) return base;
  for (let attempt = 2; ; attempt += 1) {
    const candidate = `${base}-run${attempt}`;
    if (!taken.has(candidate)) return candidate;
  }
}
