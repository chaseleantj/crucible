// Every setting a prepared run will use, to read before it starts: `crucible
// plan`. Whatever the experiment file left unsaid is marked, since a value
// nobody chose is the one that surprises.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import { armFor, environmentFor, producerFor, runtimeFor, taskFor } from "./config.js";
import { readOptionalJson } from "./json.js";
import { producerOf } from "./run.js";
import { columns, duration, paint, rule, short, tty, wrap } from "./term.js";
import type { ResolvedRun } from "./types.js";

/** The experiment file as written, kept in the run record beside the resolved settings. */
export const EXPERIMENT_FILE = "experiment.yaml";

export async function renderPlan(run: ResolvedRun): Promise<string> {
  const { config } = run;
  const written = parse(await readFile(join(run.runDir, EXPERIMENT_FILE), "utf8").catch(() => "null")) as unknown;
  /** `value`, marked when the experiment file does not set `path`. A run prepared before the file was kept cannot tell. */
  const from = (path: string, value: string): string => written === null || setIn(written, path) ? value : `${value} ${paint("yellow", "(default)")}`;
  const width = Math.min(columns(), 100);
  const fields = (rows: Array<[string, string | null | undefined]>): string[] => {
    const shown = rows.filter((row): row is [string, string] => Boolean(row[1]));
    const name = Math.max(...shown.map(([key]) => key.length));
    return shown.map(([key, value]) => {
      const lead = `  ${key.padEnd(name)}  `;
      const text = tty() ? wrap(value, width, " ".repeat(lead.length)).trimStart() : value.replace(/\n/g, `\n${" ".repeat(lead.length)}`);
      return `  ${paint("dim", key.padEnd(name))}  ${text}`;
    });
  };
  const heading = (text: string) => paint("bold", text);
  const blocks: string[] = [tty() ? `${rule(config.name)}\n${paint("dim", run.runId)}` : `${run.runId}  ${config.name}`];

  const tasks = new Set(config.arms.map((arm) => taskFor(config, arm)));
  if (tasks.size === 1) blocks.push([heading("Prompt, the same for every arm"), prompt([...tasks][0]!, width)].join("\n"));

  for (const arm of config.arms) {
    const producer = producerFor(config.producer, armFor(config, arm.label));
    const context = join(run.runDir, "frozen", producerOf(run.assignment, arm.label), "context");
    const names = async (file: string) => (await readOptionalJson<Array<{ name: string }>>(join(context, file)) ?? []).map(({ name }) => name);
    const list = (all: string[]) => all.length === 0 ? "none" : tty() && all.length > 12 ? `${all.length}: ${all.slice(0, 12).join(", ")}, …` : all.join(", ");
    const lines = [heading(arm.label)];
    if (tasks.size > 1) lines.push(prompt(taskFor(config, arm), width));
    if (arm.reuse) {
      lines.push(...fields([["output", `reused from ${arm.reuse.run}, arm ${arm.reuse.arm}; no agent runs`]]));
    } else {
      const own = (key: string) => arm.producer?.[key as keyof typeof arm.producer] !== undefined;
      lines.push(...fields([
        ["agent", producer.agent],
        ["model", own("model") ? producer.model! : from("producer.model", producer.model ?? "the CLI's own default")],
        ["effort", own("effort") ? producer.effort! : from("producer.effort", producer.effort ?? "the CLI's own default")],
        ["candidate", arm.candidate && `${short(arm.candidate.path)}${arm.candidate.replaces ? `, in place of ${arm.candidate.replaces}` : ""}`],
        ["environment", arm.environment ?? from("skills.environment", environmentFor(config, arm))],
        ["skills", list(await names("skill-catalog.json"))],
        ["subagents", list(await names("subagent-catalog.json"))],
        ["estimate", arm.estimateMs === undefined ? `none ${paint("yellow", "(it queues as if it took 30m)")}` : duration(arm.estimateMs)],
        ["inputs", arm.inputs && Object.entries(arm.inputs).map(([name, path]) => `${name} from ${short(path)}`).join(", ")],
        ["settings", producer.settings && short(producer.settings)],
        // Names only: a value could be a token.
        ["variables", producer.env && Object.keys(producer.env).join(", ")],
        ["MCP servers", producer.mcpServers && Object.keys(producer.mcpServers).join(", ")],
        ["setup", producer.setup?.join("\n")],
      ]));
    }
    blocks.push(lines.join("\n"));
  }

  if (config.judge) {
    const { judge } = config;
    const rubric = (await readFile(join(run.runDir, "rubric.md"), "utf8")).trim();
    blocks.push([heading("Judge"), ...fields([
      ["agent", judge.agent],
      ["model", from("judge.model", judge.model ?? "the CLI's own default")],
      ["effort", from("judge.effort", judge.effort ?? "the CLI's own default")],
      ["references", judge.references && short(judge.references)],
      ["rubric", short(judge.rubric)],
    ]), "", rubric.split("\n").map((line) => `  ${line}`.trimEnd()).join("\n")].join("\n"));
  } else {
    blocks.push([heading("Judge"), "  none: the outputs are captured and reported, and nothing ranks them"].join("\n"));
  }

  const runtime = runtimeFor(config);
  blocks.push([heading("Run"), ...fields([
    ["at once", from("runtime.concurrency", `${runtime.concurrency} VMs, shared with other runs on this Mac`)],
    ["each VM", `${from("runtime.memoryMb", `${runtime.memoryMb} MB of memory`)}, ${from("runtime.cpus", `${runtime.cpus} CPUs`)}`],
    ["stopped after", `${from("producer.timeout", `${duration(config.producer.timeoutMs)} per arm`)}${config.judge ? `, ${from("judge.timeout", `${duration(config.judge.timeoutMs)} for the judge`)}` : ""}`],
    ["source", `${short(config.source.path)}: ${config.source.include.join(", ")}`],
    ["withheld skills", config.skills.exclude.join(", ")],
    ["series", config.series ?? `none ${paint("yellow", "(default)")}`],
    ["archive", from("archive", config.archive ? "yes" : "no")],
    ["cleanup", from("cleanup", config.cleanup)],
  ])].join("\n"));
  blocks.push(paint("dim", `A limit written inside a prompt or a skill is not shown here. Start it with: crucible run ${run.runId} --detach`));
  return blocks.join("\n\n");
}

const prompt = (text: string, width: number): string => tty() ? wrap(text, width, "  ") : text.trim().split("\n").map((line) => `  ${line}`.trimEnd()).join("\n");

function setIn(document: unknown, path: string): boolean {
  let node = document;
  for (const key of path.split(".")) {
    if (!node || typeof node !== "object" || !(key in node)) return false;
    node = (node as Record<string, unknown>)[key];
  }
  return true;
}
