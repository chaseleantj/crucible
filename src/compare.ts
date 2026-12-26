// `crucible compare`: the outputs of one or more runs side by side in one
// browser tab, each running live, for a person to judge by eye. With `blind`
// they carry letters instead of names.
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { basename, dirname } from "node:path";
import { ARTIFACT_FILL, ARTIFACT_VIEW_FLAG } from "./artifact-view.js";
import { UserError } from "./errors.js";
import type { FoundRun } from "./find.js";
import { serveOutputs, type OutputServers } from "./serve.js";
import { done, either, paint, table, tty } from "./term.js";
import { labelsOf, openFile, outputOf } from "./view.js";

export interface Pane {
  /** What the page calls it: its arm, with what sets its run apart when there are several, or a letter. */
  title: string;
  run: FoundRun;
  arm: string;
}

/**
 * Every arm of the runs, in the experiment's order, or when blind in an order
 * drawn from the run IDs: comparing the same runs again gives the same letters.
 */
export async function panesOf(runs: FoundRun[], blind: boolean): Promise<Pane[]> {
  const apart = distinctNames(runs);
  const panes = (await Promise.all(runs.map(async (run, index) => (await labelsOf(run)).map((arm) => ({
    title: runs.length > 1 ? `${arm}, ${apart[index]}` : arm, run, arm,
  }))))).flat();
  if (!blind) return panes;
  const seed = runs.map((run) => run.runId).sort().join();
  const draw = ({ run, arm }: Pane) => createHash("sha256").update(`${seed}\0${run.runId}\0${arm}`).digest("hex");
  return panes.sort((a, b) => draw(a).localeCompare(draw(b))).map((pane, index) => ({ ...pane, title: letter(index) }));
}

/** Each run's name without the words they all start with, or its ID when that leaves two alike. */
export function distinctNames(runs: FoundRun[]): string[] {
  const names = runs.map((run) => run.name.split(/\s+/));
  let same = 0;
  while (names.every((words) => words.length > same + 1 && words[same] === names[0]![same])) same++;
  const rest = names.map((words) => words.slice(same).join(" "));
  return new Set(rest).size === rest.length ? rest : runs.map((run) => run.runId);
}

/** A to Z, then AA, AB. */
const letter = (index: number): string => (index >= 26 ? letter(Math.floor(index / 26) - 1) : "") + String.fromCharCode(65 + index % 26);

/** Which arm each letter stands for. */
export function renderKey(panes: Pane[]): string {
  return table(["letter", "arm", "run"], panes.map(({ title, arm, run }) => [title, arm, `${run.runId}  ${run.name}`]), { style: (cell, _row, column) => column === 0 ? paint("bold", cell) : cell });
}

/** Serves every pane and the page that holds them, opens it, and keeps serving until Ctrl-C. */
export async function compareRuns(runs: FoundRun[], blind: boolean): Promise<void> {
  const panes = await panesOf(runs, blind);
  const servers: OutputServers[] = [];
  const shown: Array<{ title: string; url: string }> = [];
  const missing: string[] = [];
  /** How many files each shown page asked for and did not get. */
  const absent: number[] = [];
  for (const { title, run, arm } of panes) {
    // One arm without a page must not keep the others from being seen.
    const output = await outputOf(run, arm).catch((error: unknown) => {
      if (error instanceof UserError) return null;
      throw error;
    });
    const page = output?.pages[0];
    if (!output || !page) {
      missing.push(title);
      continue;
    }
    const index = shown.length;
    const server = await serveOutputs(dirname(output.folder), [basename(output.folder)], (path) => {
      absent[index]!++;
      process.stderr.write(paint("yellow", `  ${title} asked for ${path}, which is not there, so it may not look as the arm made it.\n`));
    });
    absent.push(0);
    servers.push(server);
    const url = new URL(page.split("/").map(encodeURIComponent).join("/"), server.served[0]!.url);
    if (/\.(svg|md|markdown)$/i.test(page)) url.searchParams.set(ARTIFACT_VIEW_FLAG, ARTIFACT_FILL);
    shown.push({ title, url: url.href });
  }
  if (shown.length === 0) throw new UserError("None of these arms has a page to show yet.", { hint: `crucible status ${runs[0]!.runId} shows where the run is.` });

  const html = comparePage(shown, blind || runs.length > 1 ? "Compare" : runs[0]!.name);
  const page = createServer((request, response) => {
    if (request.url === "/absent") { response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(absent)); return; }
    if (request.url !== "/") { response.writeHead(404).end(); return; }
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }).end(html);
  });
  await new Promise<void>((resolve, reject) => { page.once("error", reject).listen(0, "127.0.0.1", resolve); });
  const { port } = page.address() as { port: number };
  const url = `http://127.0.0.1:${port}/`;
  openFile(url);
  const ids = runs.map((run) => run.runId).join(" ");
  process.stdout.write([
    done(`Showing ${shown.length} ${shown.length === 1 ? "output" : "outputs"} side by side at ${paint("underline", url)}`),
    ...(missing.length > 0 ? [paint("yellow", `  No page to show for ${either(missing)}.`)] : []),
    ...(blind ? [`  The letters stay the same. To see which arm each is: crucible compare ${ids} --key`, "  crucible list, result and show name the judge's winner, so leave them until you have decided."] : []),
    paint("dim", tty() ? "  Ctrl-C to stop serving." : "  Serving until this process is stopped."),
    "",
  ].join("\n"));
  await new Promise<void>((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  page.closeAllConnections();
  page.close();
  await Promise.all(servers.map((server) => server.close()));
}

/**
 * Each output is drawn at a desktop's width and scaled down, so a page shows
 * its desktop layout rather than a phone's. A button or a number key fills the
 * tab with one; All or 0 goes back.
 */
export function comparePage(panes: Array<{ title: string; url: string }>, title: string): string {
  const escape = (text: string) => text.replace(/[&<>"]/g, (character) => `&#${character.charCodeAt(0)};`);
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)}</title>
<style>
  :root { color-scheme: light dark; --line: light-dark(#d8d8d8, #3a3a3a); --back: light-dark(#f3f3f3, #1a1a1a); --text: light-dark(#1c1c1c, #ececec); }
  * { box-sizing: border-box; }
  body { margin: 0; height: 100vh; display: flex; flex-direction: column; background: var(--back); color: var(--text); font: 15px/1.4 system-ui, sans-serif; }
  nav { display: flex; gap: 4px; padding: 8px; overflow-x: auto; flex: none; }
  button { font: inherit; color: inherit; background: none; border: 0; border-radius: 6px; padding: 6px 14px; white-space: nowrap; cursor: pointer; }
  button:hover { background: var(--line); }
  button[aria-pressed=true] { background: var(--text); color: var(--back); }
  button:focus-visible, a:focus-visible { outline: 2px solid Highlight; outline-offset: 2px; }
  main { flex: 1; min-height: 0; display: grid; gap: 8px; padding: 0 8px 8px; }
  section { min-width: 0; min-height: 0; display: flex; flex-direction: column; }
  h2 { font-size: 15px; font-weight: 600; margin: 0; padding: 4px 2px; display: flex; justify-content: space-between; gap: 12px; }
  h2 span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  h2 a { color: inherit; font-weight: 400; white-space: nowrap; }
  h2 em { font-style: normal; font-weight: 400; color: light-dark(#a04000, #ffb070); margin-right: auto; white-space: nowrap; }
  .view { flex: 1; min-height: 0; overflow: hidden; border: 1px solid var(--line); border-radius: 6px; background: #fff; }
  iframe { border: 0; display: block; transform-origin: 0 0; }
  main.one section:not(.on) { display: none; }
  main.one h2:not(:has(em:not([hidden]))) { display: none; }
</style>
<nav aria-label="Outputs"><button data-show="-1" aria-pressed="true">All</button>${panes.map((pane, index) => `<button data-show="${index}" aria-pressed="false">${escape(pane.title)}</button>`).join("")}</nav>
<main>${panes.map((pane) => `<section><h2><span>${escape(pane.title)}</span><em hidden></em><a href="${escape(pane.url)}" target="_blank" rel="noopener">Open in a tab</a></h2><div class="view"><iframe src="${escape(pane.url)}" title="${escape(pane.title)}" allow="autoplay; fullscreen"></iframe></div></section>`).join("")}</main>
<script>
  const main = document.querySelector("main"), sections = [...main.children], buttons = [...document.querySelectorAll("button")];
  const DESKTOP = 1440;
  let shown = -1;
  function layout() {
    const count = shown < 0 ? sections.length : 1;
    // Four read better as two by two; past three across, each is too small to judge.
    const across = innerWidth < 700 ? 1 : count === 4 ? 2 : Math.min(count, 3);
    main.style.gridTemplateColumns = "repeat(" + across + ", minmax(0, 1fr))";
    main.style.gridAutoRows = Math.ceil(count / across) > 2 ? "45vh" : "minmax(0, 1fr)";
    main.style.overflowY = Math.ceil(count / across) > 2 ? "auto" : "hidden";
    main.classList.toggle("one", shown >= 0);
    sections.forEach((section, index) => section.classList.toggle("on", index === shown));
    for (const view of document.querySelectorAll(".view")) {
      if (!view.clientWidth) continue;
      const scale = Math.min(1, view.clientWidth / DESKTOP), frame = view.firstChild;
      frame.style.width = view.clientWidth / scale + "px";
      frame.style.height = view.clientHeight / scale + "px";
      frame.style.transform = "scale(" + scale + ")";
    }
  }
  function show(index) {
    shown = index;
    for (const button of buttons) button.setAttribute("aria-pressed", String(Number(button.dataset.show) === index));
    layout();
  }
  for (const button of buttons) button.onclick = () => show(Number(button.dataset.show));
  addEventListener("keydown", (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (step) show((shown + 1 + step + buttons.length) % buttons.length - 1);
    else if (event.key === "Escape") show(-1);
    else if (/^[0-9]$/.test(event.key) && Number(event.key) <= sections.length) show(Number(event.key) - 1);
  });
  addEventListener("resize", layout);
  // A page missing its files must not be judged as if the arm made it that way.
  setInterval(async () => {
    const counts = await fetch("/absent").then((response) => response.json()).catch(() => []);
    counts.forEach((count, index) => {
      const note = sections[index].querySelector("em");
      note.hidden = !count;
      note.textContent = count + (count === 1 ? " file" : " files") + " missing";
      note.title = "The page asked for files that are not there, so it may not look as the arm made it.";
    });
  }, 1500);
  layout();
</script>
`;
}
