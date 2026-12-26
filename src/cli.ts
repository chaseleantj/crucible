import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync, writeSync } from "node:fs";
import { copyFile, constants } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { archiveRun } from "./archive.js";
import { captureRun } from "./capture.js";
import { loadConfig } from "./config.js";
import { UserError, errorMessage } from "./errors.js";
import { compareRuns, panesOf, renderKey } from "./compare.js";
import { findRecord, findRun, newestResult, readResult, recordOf, reportedResults, searchRuns, type FoundRun } from "./find.js";
import { describeOutcome } from "./html.js";
import { judgeRun } from "./judge.js";
import { RUNNER_ROOT, pathsConfig } from "./paths.js";
import { chromiumProblem } from "./playwright.js";
import { pick } from "./pick.js";
import { EXPERIMENT_FILE, renderPlan } from "./plan.js";
import { prepareRun } from "./prepare.js";
import { AUTO_PRUNE_MIN_AGE_DAYS, formatBytes, pruneCandidates, pruneOldRuns, pruneRun } from "./prune.js";
import { reportRun, cleanRun } from "./report.js";
import { listRuns, loadRun, loadRunLocation } from "./run.js";
import { claimRunner, readRunState } from "./state.js";
import { agentChecks, startRun, stopRun } from "./runner.js";
import { harborChecks } from "./harbor.js";
import { renderSeries, renderSeriesIndex } from "./series.js";
import { renderSnapshot, snapshot, underWay, waitStatus, watchStatus } from "./status.js";
import { checkArchive, deleteEach, scanExperiments, storeRoots, type LiveRun } from "./store.js";
import { canAsk, columns, done, either, fit, paint, printError, rule, short, suggest, table, tty, wrap } from "./term.js";
import { printTranscript } from "./transcript.js";
import { AGENTS, type AgentName, type ResolvedRun, type ShotIndex } from "./types.js";
import { SETTINGS, loadUserConfig } from "./user-config.js";
import { openReport, renderResult, serveArm } from "./view.js";

type Flags = Map<string, string | true>;

interface Command {
  group: Group;
  /** The plain arguments, as help shows them. */
  args: string;
  min?: number;
  /** The most plain arguments it takes; Infinity for a list. */
  max: number;
  /** Each option, with the name of its value when it takes one. */
  flags?: Record<string, { about: string; value?: string }>;
  summary: string;
  about?: string;
  examples?: Array<[string, string]>;
  action: (args: string[], flags: Flags) => Promise<void>;
}

const GROUPS = ["Run an experiment", "Watch and read results", "Look after the store", "Set up"] as const;
type Group = (typeof GROUPS)[number];

const RUN_REF = "A run is named by its ID, such as ab-1c627201, or any unique start of it, such as 1c62.";
/** For the commands that only read. */
const NAMED_REF = "Name a run by any start of its ID, such as 1c62, or by words in its name, such as voyage. When several match, a terminal lets you pick and a pipe lists them.";
const ARM_REF = "An arm goes by its label, which can be cut short.";
const DETACH = {
  about: "keep going in the background after this terminal or agent session ends",
};

// Every command, in the order help lists them.
const COMMANDS: Record<string, Command> = {
  run: {
    group: "Run an experiment",
    args: "<experiment.yaml | run>",
    min: 1,
    max: 1,
    flags: { "--detach": DETACH, "--no-archive": { about: "leave the result out of the archive" } },
    summary: "Prepare, produce, judge, report and archive in one go",
    about: `Stops at the first failure. Given a run instead of a file, it continues that prepared run. After archiving, it prunes archived run records older than ${AUTO_PRUNE_MIN_AGE_DAYS} days.\n\nAlways add --detach when the session that starts it may close first: the credential brokers live in this process, so ending it fails every agent.`,
    examples: [["crucible run experiment.yaml --detach", "the usual way to start"], ["crucible run 1c62", "continue a prepared run"]],
    action: runCommand,
  },
  prepare: {
    group: "Run an experiment",
    args: "<experiment.yaml>",
    min: 1,
    max: 1,
    summary: "Freeze the inputs and print the run ID",
    action: async ([file]) => {
      const run = await prepareFile(file!);
      // The ID alone in a pipe, so a script can capture it.
      stdout.write(tty() ? `${done(`Prepared ${paint(["bold", "cyan"], run.runId)}`)}\n${paint("dim", `  Check it with crucible plan ${run.runId}, then start it with crucible run ${run.runId} --detach`)}\n` : `${run.runId}\n`);
    },
  },
  plan: {
    group: "Run an experiment",
    args: "<run>",
    min: 1,
    max: 1,
    summary: "Show every setting a prepared run will use, marking the defaults",
    about: `Each arm's full prompt, agent, model, effort, skills, estimate and setup; the judge and its whole rubric; and the memory, concurrency and limits. Read it before starting: whatever the experiment file did not set is marked (default). ${NAMED_REF}`,
    examples: [["crucible plan $(crucible prepare experiment.yaml)", "freeze a run and read it, starting nothing"]],
    action: async ([ref]) => {
      const found = await chooseRun(ref!);
      if (found) stdout.write(`${await renderPlan(await loadRun(recordOf(found)))}\n`);
    },
  },
  start: {
    group: "Run an experiment",
    args: "<run>",
    min: 1,
    max: 1,
    flags: { "--detach": DETACH },
    summary: "Launch a run's pending producers, relaunching failed or stopped arms",
    action: async ([ref], flags) => {
      const run = await loadRun(findRecord(ref!));
      if (flags.has("--detach")) return launchDetached(run, ["start", run.runId]);
      if (await startRun(run) === "stopped") {
        stdout.write(`Stopped ${run.runId}. Relaunch its arms with: crucible start ${run.runId}\n`);
        return;
      }
      stdout.write(`${done(`Producers complete for ${run.runId}`)}\n`);
    },
  },
  stop: {
    group: "Run an experiment",
    args: "<run>",
    min: 1,
    max: 1,
    summary: "Stop a run's producers or its judge",
    about: "Stopped producers are relaunched by crucible start; a stopped judge leaves the outputs ready for another crucible judge.",
    action: async ([ref]) => {
      const run = await loadRun(findRecord(ref!));
      await stopRun(run);
      stdout.write(`${done(`Stopped ${run.runId}`)}\n`);
    },
  },
  judge: {
    group: "Run an experiment",
    args: "<run>",
    min: 1,
    max: 1,
    flags: { "--detach": DETACH },
    summary: "Judge the anonymous outputs",
    action: async ([ref], flags) => {
      const run = await loadRun(findRecord(ref!));
      if (flags.has("--detach")) return launchDetached(run, ["judge", run.runId]);
      await judgeRun(run);
      stdout.write(`${done(`Judgment complete for ${run.runId}`)}\n`);
    },
  },
  capture: {
    group: "Run an experiment",
    args: "<run>",
    min: 1,
    max: 1,
    summary: "Picture each arm's pages, for a run with judge: none",
    action: async ([ref]) => {
      stdout.write(`${describeCapture(await captureRun(await loadRun(findRecord(ref!))))}\n`);
    },
  },
  report: {
    group: "Run an experiment",
    args: "<run>",
    min: 1,
    max: 1,
    summary: "Write result.json and the report, and print the report's path",
    action: async ([ref]) => {
      stdout.write(`${await reportRun(await loadRun(findRecord(ref!)))}\n`);
    },
  },
  archive: {
    group: "Run an experiment",
    args: "<run>",
    min: 1,
    max: 1,
    flags: {
      "--to": { about: "archive into this folder instead", value: "dir" },
      "--build-dir": { about: "take each arm's pages from this build folder in its workspace", value: "dir" },
    },
    summary: "Copy the run into the archive and print the entry's path",
    action: async ([ref], flags) => {
      const run = await loadRun(findRecord(ref!));
      stdout.write(`${await archiveRun(run, flags.get("--to") as string | undefined, flags.get("--build-dir") as string | undefined)}\n`);
    },
  },
  list: {
    group: "Watch and read results",
    args: "[filter]",
    max: 1,
    flags: { "--all": { about: "every result, not only the newest" }, "--json": { about: "the whole store as JSON" } },
    summary: "Runs at work, runs not archived, and the newest results",
    about: "A filter keeps the runs whose ID, name, series or arms contain it. This is what crucible on its own runs.",
    examples: [["crucible list", "what's going on"], ["crucible list peak-presentation", "one experiment's runs"], ["crucible list --all", "every result"]],
    action: listCommand,
  },
  status: {
    group: "Watch and read results",
    args: "[run...]",
    max: Infinity,
    flags: {
      "--watch": { about: "redraw as it changes, until nothing is at work" },
      "-w": { about: "the same as --watch" },
      "--wait": { about: "print nothing until the runs end or an agent stalls, then where they stand; for an agent" },
      "--json": { about: "the same facts as JSON, for an agent" },
    },
    summary: "Show how each arm is doing: time, memory, and what it is up to",
    about: `Without a run it shows every run at work, and any that broke off in the last day, with the command that carries it on.\n\nMemory is what the arm's VM holds now against its limit; past the limit the arm is killed. Expected is the experiment's estimate.\n\nStates: queued waits for a free VM; booting prepares it; quiet means five minutes without output and stalled fifteen; dead means the process running it is gone.\n\n${NAMED_REF}`,
    examples: [["crucible status", "everything at work, once"], ["crucible status -w", "keep following it"], ["crucible status 1c62 8b71 --wait", "block until both end, for an agent"], ["crucible status --json", "for an agent"]],
    action: statusCommand,
  },
  result: {
    group: "Watch and read results",
    args: "[run]",
    max: 1,
    flags: { "--json": { about: "print result.json" } },
    summary: "Print a run's outcome, scores, time, cost and memory, and warnings",
    about: `Without a run, the newest result. Cost is what the agent itself reported at API prices; an agent that reports none shows a dash. Reads the archived copy when there is one, so it works after the run record is pruned. ${NAMED_REF}`,
    examples: [["crucible result", "the newest result"], ["crucible result voyage", "a run by its name"]],
    action: async ([ref], flags) => {
      const found = ref ? await chooseRun(ref) : newestResult();
      if (!found) return;
      if (flags.has("--json")) {
        const result = readResult(found);
        if (!result) throw new UserError(`${found.runId} has no result yet.`);
        stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else stdout.write(`${await renderResult(found)}\n`);
    },
  },
  show: {
    group: "Watch and read results",
    args: "[run] [arm] [page]",
    max: 3,
    summary: "Open a run's report in the browser, or serve one arm's output live",
    about: `Without a run, the newest result's report. With an arm, it serves that arm's output on a local port and opens the page that stands for it, or the page you name, until Ctrl-C; served, so scripts, decks and 3D scenes run as they did for the judge. An arm can be opened as soon as it finishes, while others still work.\n\n${NAMED_REF} ${ARM_REF}`,
    examples: [["crucible show", "the newest report"], ["crucible show 1c62 beyond-correct", "one arm, live"], ["crucible show 1c62 x2 slides/index.html", "a page of it"]],
    action: async ([ref, arm, page]) => {
      const found = ref ? await chooseRun(ref) : newestResult();
      if (!found) return;
      if (arm) await serveArm(found, arm, page);
      else openReport(found);
    },
  },
  compare: {
    group: "Watch and read results",
    args: "[run...]",
    max: Infinity,
    flags: {
      "--blind": { about: "call the arms A, B, C in a shuffled order, to judge them before knowing which is which" },
      "--key": { about: "print which arm each blind letter stands for, and open nothing" },
    },
    summary: "Open every arm's output side by side in one browser tab",
    about: `Without a run, the newest result. Each output runs live at a desktop's width. Click a name, or press its number, to see it alone; the arrow keys step through them. Several runs share the page, so a new version can sit beside an old one. It serves until Ctrl-C.\n\nBlind letters depend only on which runs are named, so the same runs always get the same letters.\n\n${NAMED_REF}`,
    examples: [["crucible compare", "the newest run"], ["crucible compare 1c62 --blind", "judge it yourself first"], ["crucible compare 1c62 --key", "then see which was which"], ["crucible compare 1c62 8b71", "two runs on one page"]],
    action: async (refs, flags) => {
      const found = refs.length > 0 ? await chooseRuns(refs) : [newestResult()];
      if (!found) return;
      if (flags.has("--key")) stdout.write(`${renderKey(await panesOf(found, true))}\n`);
      else await compareRuns(found, flags.has("--blind"));
    },
  },
  logs: {
    group: "Watch and read results",
    args: "[run] [arm]",
    max: 2,
    flags: { "--follow": { about: "keep printing as it grows" }, "-f": { about: "the same as --follow" }, "--full": { about: "with an arm: every tool's whole input and output" } },
    summary: "Print what an arm's agent did, step by step, or the runner's own log",
    about: `With an arm, or judge: what its agent said and each tool it called, with the minutes since it started and a bar beside its subagents' work. It shows whether the arm really did what the test is about, such as open its references. Transcripts go when the run record is pruned.\n\nWithout an arm, the end of runner.log, where a detached run writes. Read it when a run does not start or reads dead.\n\n${NAMED_REF} ${ARM_REF}`,
    examples: [["crucible logs 1c62 no-skill", "what that arm did"], ["crucible logs 1c62 judge -f", "follow the judge"], ["crucible logs 1c62", "the runner's own log"]],
    action: async ([ref, arm], flags) => {
      const found = ref ? await chooseRun(ref) : findRun(await newestRecord());
      if (!found) return;
      const runId = recordOf(found);
      const follow = flags.has("--follow") || flags.has("-f");
      if (arm) return printTranscript(await loadRun(runId), arm, { follow, full: flags.has("--full") });
      if (flags.has("--full")) throw new UserError("--full needs an arm.", { hint: `crucible logs ${runId} <arm> --full` });
      const log = join(pathsConfig().runRoot, runId, "runner.log");
      if (!existsSync(log)) throw new UserError(`${runId} has no runner.log.`, { hint: "Only a run started with --detach writes one." });
      if (tty()) stdout.write(`${rule(`${runId} runner.log`)}\n`);
      spawnSync("tail", ["-n", "40", ...(follow ? ["-f"] : []), log], { stdio: "inherit" });
    },
  },
  series: {
    group: "Watch and read results",
    args: "[name]",
    max: 1,
    summary: "Tally the runs of one series, or list every series",
    action: async ([name]) => {
      const results = reportedResults();
      if (name && !results.some((result) => result.series === name)) {
        const near = suggest(name, results.map((result) => result.series).filter((series): series is string => !!series));
        throw new UserError(`No reported run has series ${name}.`, { hint: near.length ? `Did you mean ${either(near)}?` : "crucible series lists every series." });
      }
      stdout.write(`${name ? renderSeries(results, name) : renderSeriesIndex(results)}\n`);
    },
  },
  clean: {
    group: "Look after the store",
    args: "<run>",
    min: 1,
    max: 1,
    flags: { "--yes": { about: "skip the confirmation" } },
    summary: "Remove a run's temporary workspaces, keeping its record",
    action: async ([ref], flags) => {
      // Cleanup only needs to know where the run put its workspace, so a run
      // whose frozen experiment no longer loads can still be cleaned.
      const run = await loadRunLocation(findRecord(ref!));
      stdout.write(`Temporary workspace: ${run.tempDir}\n`);
      if (!flags.has("--yes") && !await confirm("Remove this temporary workspace?", "Cleanup")) {
        stdout.write("Cleanup cancelled.\n");
        return;
      }
      for (const removed of await cleanRun(run)) stdout.write(`Removed ${removed}\n`);
    },
  },
  delete: {
    group: "Look after the store",
    args: "<run...>",
    min: 1,
    max: Infinity,
    flags: { "--yes": { about: "skip the confirmation" } },
    summary: "Delete runs for good: the archive entry and the run record",
    about: `A run with an agent at work is refused. It asks before deleting, unless --yes is given; without a terminal to ask in, --yes is required. ${RUN_REF}`,
    examples: [["crucible delete 1c62 8b71", "two runs"]],
    action: deleteCommand,
  },
  prune: {
    group: "Look after the store",
    args: "",
    max: 0,
    flags: {
      "--older-than": { about: `also take finished runs never archived, older than this; unfinished runs go after this rather than ${AUTO_PRUNE_MIN_AGE_DAYS}`, value: "days" },
      "--yes": { about: "remove them; without it, a dry run" },
    },
    summary: "Delete run records the archive holds, and old runs that never finished",
    action: pruneCommand,
  },
  check: {
    group: "Look after the store",
    args: "[dir...]",
    max: Infinity,
    summary: "Validate archive entries, by default the whole archive",
    action: checkCommand,
  },
  init: {
    group: "Set up",
    args: "[path]",
    max: 1,
    summary: "Write a starter experiment file, experiment.yaml by default",
    action: initCommand,
  },
  doctor: {
    group: "Set up",
    args: "[agent...]",
    max: Infinity,
    summary: "Check Harbor, provider logins and Chromium without starting a run",
    action: doctorCommand,
  },
  config: {
    group: "Set up",
    args: "",
    max: 0,
    summary: "Show the resolved settings and where each came from",
    action: configCommand,
  },
  help: {
    group: "Set up",
    args: "[command]",
    max: 1,
    summary: "Show help for crucible or one of its commands",
    action: async ([name]) => {
      if (name && !(name in COMMANDS)) {
        const near = suggest(name, Object.keys(COMMANDS));
        throw new UserError(`No command named ${name}.`, { hint: near.length ? `Did you mean ${either(near)}?` : "Run crucible help to see them." });
      }
      stdout.write(help(name));
    },
  },
};
const HELP_FLAGS = ["-h", "--help"];

async function main(argv: string[]): Promise<void> {
  const [first, ...args] = argv;
  // No command lists what's going on; a leading -h or --help is the overview.
  const name = first === undefined ? "list" : HELP_FLAGS.includes(first) ? "help" : first;
  if (name.startsWith("-")) throw new UserError(`Unknown option ${name}.`, { hint: "Run crucible help to see the commands." });
  const command = COMMANDS[name];
  if (!command) {
    // A word that isn't a command may name a run: where it stands, or its result once it has one.
    const words = argv.join(" ");
    if (searchRuns(words).length > 0) {
      const found = await chooseRun(words);
      if (found) await COMMANDS[readResult(found) ? "result" : "status"]!.action([found.runId], new Map());
      return;
    }
    const near = suggest(name, Object.keys(COMMANDS));
    throw new UserError(`Unknown command ${name}.`, { hint: near.length ? `Did you mean crucible ${either(near)}?` : "Run crucible help to see the commands." });
  }
  const end = args.includes("--") ? args.indexOf("--") : args.length;
  if (args.slice(0, end).some((arg) => HELP_FLAGS.includes(arg))) {
    stdout.write(help(name === "help" ? undefined : name));
    return;
  }
  const { positional, flags } = parse(name, args);
  await command.action(positional, flags);
}

/** Splits a command's arguments into plain ones and its options, rejecting anything it doesn't take. */
function parse(name: string, list: string[]): { positional: string[]; flags: Flags } {
  const { min = 0, max, flags: known = {} } = COMMANDS[name]!;
  const positional: string[] = [];
  const flags: Flags = new Map();
  for (let index = 0; index < list.length; index++) {
    const arg = list[index]!;
    // Everything after -- is a plain argument, even if it starts with a dash.
    if (arg === "--") {
      positional.push(...list.slice(index + 1));
      break;
    }
    if (!arg.startsWith("-") || arg === "-") {
      positional.push(arg);
      continue;
    }
    const [flag, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    const spec = known[flag];
    if (!spec) {
      const near = suggest(flag, Object.keys(known));
      throw new UserError(`crucible ${name} has no option ${flag}.`, {
        hint: near.length ? `Did you mean ${either(near)}?` : Object.keys(known).length ? `It takes ${either(Object.keys(known))}.` : `It takes no options. See crucible help ${name}.`,
      });
    }
    if (flags.has(flag)) throw new UserError(`${flag} is given twice.`);
    if (spec.value) {
      const value = inline ?? list[++index];
      if (value === undefined || value === "" || value.startsWith("-")) throw new UserError(`${flag} needs a ${spec.value}.`, { hint: `Usage: ${synopsis(name)}` });
      flags.set(flag, value);
    } else {
      if (inline !== undefined) throw new UserError(`${flag} takes no value.`);
      flags.set(flag, true);
    }
  }
  if (positional.some((arg) => !arg.trim())) throw new UserError("An argument is empty.", { hint: `Usage: ${synopsis(name)}` });
  if (positional.length < min) throw new UserError(`crucible ${name} needs ${COMMANDS[name]!.args.split(" ")[0]}.`, { hint: `Usage: ${synopsis(name)}` });
  if (positional.length > max) {
    const wanted = max === 0 ? "takes no arguments" : `takes at most ${max} argument${max === 1 ? "" : "s"}`;
    throw new UserError(`crucible ${name} ${wanted}, not ${positional.length}.`, { hint: `Usage: ${synopsis(name)}` });
  }
  return { positional, flags };
}

function synopsis(name: string): string {
  const { args, flags = {} } = COMMANDS[name]!;
  return ["crucible", name, args, ...Object.entries(flags).map(([flag, { value }]) => `[${flag}${value ? ` <${value}>` : ""}]`)].filter(Boolean).join(" ");
}

// The overview, or one command's page.
function help(name?: string): string {
  const heading = (text: string) => paint(["bold", "underline"], text);
  const dim = (text: string) => paint("dim", text);
  const lines: string[] = [];
  if (!name) {
    lines.push(`${paint(["bold", "magenta"], "crucible")} ${dim("— blinded A/B tests of coding agents, their skills, models and tools")}`, "");
    lines.push(heading("Usage"), `  crucible ${dim("<command> [arguments] [options]")}`, `  crucible ${dim("<run>       where it stands, or its result")}`, `  crucible ${dim("            the same as crucible list")}`, "");
    const width = Math.max(...Object.entries(COMMANDS).map(([key, { args }]) => `${key} ${args}`.trimEnd().length));
    for (const group of GROUPS) {
      lines.push(heading(group));
      for (const [key, { args, summary }] of Object.entries(COMMANDS).filter(([, command]) => command.group === group)) {
        const left = `${key} ${args}`.trimEnd();
        // A summary too long for the terminal wraps under itself, not under the command.
        const text = wrap(summary, columns(), " ".repeat(width + 5)).trimStart();
        lines.push(`  ${paint("cyan", key)}${args ? ` ${dim(args)}` : ""}${" ".repeat(width - left.length)}   ${text}`);
      }
      lines.push("");
    }
    lines.push(heading("Examples"), ...rows([
      ["crucible run experiment.yaml --detach", "start a test in the background"],
      ["crucible status -w", "follow everything that is running"],
      ["crucible result voyage", "a run's result, found by its name"],
      ["crucible compare 1c62 --blind", "judge the outputs side by side yourself"],
      ["crucible logs 1c62 no-skill", "what one arm's agent did"],
    ]), "");
    lines.push(dim(wrap(`${RUN_REF} Run crucible help <command> for a command's details, or add -h to any command. Docs: docs/commands.md.`, Math.min(columns(), 88))));
  } else {
    const { summary, about, flags = {}, examples = [] } = COMMANDS[name]!;
    const title = `crucible ${name}`;
    lines.push(`${paint(["bold", "magenta"], title)} ${dim(fit(`— ${summary.charAt(0).toLowerCase()}${summary.slice(1)}`, columns() - title.length - 1))}`, "");
    lines.push(heading("Usage"), `  ${synopsis(name)}`, "");
    if (about) lines.push(wrap(about, Math.min(columns(), 88), "  "), "");
    const options: Array<[string, string]> = [...Object.entries(flags).map(([flag, { about: text, value }]): [string, string] => [`${flag}${value ? ` <${value}>` : ""}`, text]), ["-h, --help", "show this help"]];
    lines.push(heading("Options"), ...rows(options, (text) => paint("cyan", text)), "");
    if (examples.length) lines.push(heading("Examples"), ...rows(examples), "");
    lines.pop();
  }
  return `${lines.join("\n")}\n`;

  function rows(pairs: Array<[string, string]>, left = (text: string) => text): string[] {
    const width = Math.max(...pairs.map(([text]) => text.length));
    return pairs.map(([text, note]) => `  ${left(text)}${note ? `${" ".repeat(width - text.length)}   ${dim(fit(note, columns() - width - 5))}` : ""}`);
  }
}

/**
 * The run `ref` means, for a command that only reads. When it fits several, a
 * person picks one and an agent gets the list. Null when they cancel.
 */
async function chooseRun(ref: string): Promise<FoundRun | null> {
  const matches = searchRuns(ref);
  if (matches.length === 0) return findRun(ref);
  if (matches.length === 1) return matches[0]!;
  const entries = matches.map((run) => ({ name: run.runId, note: `${run.at.slice(0, 10)}  ${run.name}`, value: run }));
  if (canAsk()) return pick("crucible", entries);
  const listed = entries.slice(0, 10).map(({ name, note }) => `${name}  ${note}`);
  throw new UserError(`${ref} matches ${matches.length} runs.`, { hint: ["Name one by its ID:", ...listed, ...(matches.length > 10 ? [`and ${matches.length - 10} more: crucible list "${ref}"`] : [])].join("\n  ") });
}

async function chooseRuns(refs: string[]): Promise<FoundRun[] | null> {
  const runs = new Map<string, FoundRun>();
  for (const ref of refs) {
    const found = await chooseRun(ref);
    if (!found) return null;
    runs.set(found.runId, found);
  }
  return [...runs.values()];
}

async function statusCommand(refs: string[], flags: Flags): Promise<void> {
  const watching = flags.has("--watch") || flags.has("-w");
  if (watching && (flags.has("--wait") || flags.has("--json"))) throw new UserError("--watch draws for a person, so it takes neither --wait nor --json.");
  const chosen = await chooseRuns(refs);
  if (!chosen) return;
  const named = refs.length > 0 ? await Promise.all(chosen.map((found) => loadRun(recordOf(found)))) : undefined;
  if (watching) return watchStatus(named);
  if (flags.has("--wait")) {
    const { result, ending, ok } = await waitStatus(named);
    stdout.write(flags.has("--json") ? `${JSON.stringify({ ok, ending, ...result }, null, 2)}\n` : `${renderSnapshot(result)}\n\n${ending}\n`);
    if (!ok) process.exitCode = 1;
    return;
  }
  const now = await snapshot(named);
  stdout.write(flags.has("--json") ? `${JSON.stringify(now, null, 2)}\n` : `${renderSnapshot(now)}\n`);
}

/** Freezes an experiment file into a run, keeping the file as written so `crucible plan` can tell a choice from a default. */
async function prepareFile(file: string): Promise<ResolvedRun> {
  const run = await prepareRun(await loadConfig(file));
  await copyFile(file, join(run.runDir, EXPERIMENT_FILE));
  return run;
}

async function runCommand([target]: string[], flags: Flags): Promise<void> {
  const archive = !flags.has("--no-archive");
  // A run instead of a file continues that prepared run; this is also how
  // --detach hands the run it prepared to the background process.
  const isFile = existsSync(target!) || /\.ya?ml$/i.test(target!);
  const run = isFile ? await prepareFile(target!) : await loadRun(findRecord(target!));
  if (isFile) stdout.write(`${done(`Prepared ${run.runId}`)}\n`);
  if (flags.has("--detach")) return launchDetached(run, ["run", run.runId, ...(archive ? [] : ["--no-archive"])]);
  if (await startRun(run) === "stopped") {
    stdout.write(`Stopped ${run.runId}. Continue it with: crucible run ${run.runId}\n`);
    return;
  }
  stdout.write(`${done(`Producers complete for ${run.runId}`)}\n`);
  // With no judge nothing ranks the outputs, so the runner pictures them
  // itself and the report says what they cost.
  if (run.config.judge) await judgeRun(run);
  else stdout.write(`${describeCapture(await captureRun(run))}\n`);
  stdout.write(`${done(`Report: ${await reportRun(run)}`)}\n`);
  // Archiving copies the producer workspaces, so it has to happen before an
  // automatic cleanup removes them.
  if (archive && run.config.archive) {
    stdout.write(`${done(`Archive: ${await archiveRun(run)}`)}\n`);
    await pruneAfterArchive(run.runId);
  }
  if (run.config.cleanup === "automatic") await cleanRun(run);
}

/**
 * Relaunch a command as a background process in its own session, with stdin
 * closed and its output appended to runner.log in the run directory. The
 * credential brokers live in the runner process, so a runner tied to a
 * terminal or agent session would take every producer down with it.
 */
async function launchDetached(run: ResolvedRun, args: string[]): Promise<void> {
  const log = join(run.runDir, "runner.log");
  const view = await claimRunner(run.runDir, args[0] === "judge" ? "judge" : "start", () => {
    const output = openSync(log, "a", 0o600);
    try {
      writeSync(output, `\n${new Date().toISOString()} crucible ${args.join(" ")}\n`);
      const child = spawn(process.execPath, [...process.execArgv, process.argv[1]!, ...args], {
        detached: true,
        stdio: ["ignore", output, output],
      });
      if (!child.pid) throw new UserError("Could not launch the background runner.");
      child.unref();
      return child.pid;
    } finally {
      closeSync(output);
    }
  });
  stdout.write([
    done(`Running ${run.runId} in the background (pid ${view.runner!.pid}).`),
    `Log: ${log}`,
    `Follow it with: crucible status ${run.runId} --watch, or block until it ends with --wait`,
    "",
  ].join("\n"));
}

/** The newest run record, for commands that default to it. */
async function newestRecord(): Promise<string> {
  const runs = await listRuns();
  if (runs.length === 0) throw new UserError("There are no runs.", { hint: "crucible run <experiment.yaml> --detach starts one." });
  return runs.at(-1)!.runId;
}

/** A starter experiment, copied from the one this package ships; never over an existing file. */
async function initCommand([target = "experiment.yaml"]: string[]): Promise<void> {
  const destination = resolve(target);
  try {
    await copyFile(resolve(RUNNER_ROOT, "example.yaml"), destination, constants.COPYFILE_EXCL);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new UserError(`${destination} already exists; choose another path`);
    throw error;
  }
  stdout.write(`${done(`Wrote ${destination}.`)} Edit its arms, source, task, and judge, then: crucible run ${target}\n`);
}

/** How many results `list` shows in a terminal without --all or a filter. */
const NEWEST = 12;

/** Runs at work, then runs not archived, then the newest archived results, all read through the store. */
async function listCommand([filter]: string[], flags: Flags): Promise<void> {
  const { runRoot, archiveRoot } = pathsConfig();
  const scan = scanExperiments({ archiveRoot, runsRoot: runRoot });
  if (flags.has("--json")) {
    stdout.write(`${JSON.stringify(scan, null, 2)}\n`);
    return;
  }
  const needle = filter?.toLowerCase() ?? "";
  const matches = (...fields: Array<string | null | undefined>) => !needle || fields.some((field) => field?.toLowerCase().includes(needle));
  const keep = (run: LiveRun) => matches(run.runId, run.name, ...run.labels);
  // A run whose runner died can still look at work in its record; it belongs with the unfinished ones.
  const candidates = scan.live.inFlight.filter(keep);
  const alive = await Promise.all(candidates.map(async (run) => underWay(await readRunState(run.path))));
  const inFlight = candidates.filter((_run, index) => alive[index]);
  const unfinished = [...candidates.filter((_run, index) => !alive[index]).map((run) => ({ ...run, phase: "dead" })), ...scan.live.unfinished.filter(keep)];
  const results = scan.results
    .filter(({ name, result }) => matches(result.runId, result.name, result.series, name, ...result.arms.map((arm) => arm.label)));
  // A pipe gets every result: an agent reading it must not miss a run.
  const shown = flags.has("--all") || needle || !tty() ? results : results.slice(0, NEWEST);
  if (needle && inFlight.length + unfinished.length + results.length === 0) {
    throw new UserError(`Nothing matches ${filter}.`, { hint: "Try a shorter word, or crucible list --all." });
  }

  const blocks: string[] = [];
  const section = (title: string, count: string) => `${paint("bold", title)}${tty() ? `  ${paint("dim", count)}` : ""}`;
  const live = (run: LiveRun) => [run.runId, run.phase, run.startedAt.slice(0, 10), run.name];
  const phaseColour = (phase: string) => phase === "producing" || phase === "judging" ? "green" : /failed|stopped|interrupted|dead/.test(phase) ? "red" : "yellow";
  const liveStyle = (cell: string, _row: number, column: number) => column === 0 ? paint("cyan", cell) : column === 1 ? paint(phaseColour(cell), cell) : column === 2 ? paint("dim", cell) : cell;
  if (inFlight.length > 0) {
    blocks.push(`${section("Running", `${inFlight.length} · crucible status -w to follow`)}\n${table(["run", "phase", "started", "name"], inFlight.map(live), { flex: 3, style: liveStyle })}`);
  }
  if (unfinished.length > 0) {
    blocks.push(`${section("Not archived", `${unfinished.length} · in ${short(runRoot)}`)}\n${table(["run", "phase", "started", "name"], unfinished.map(live), { flex: 3, style: liveStyle })}`);
  }
  const counted = shown.length < results.length ? `newest ${shown.length} of ${results.length}` : `${results.length}`;
  blocks.push(`${section("Results", `${counted} · in ${short(archiveRoot)}`)}\n${shown.length === 0 ? paint("dim", "None yet.") : table(
    ["run", "reported", "outcome", "name"],
    shown.map(({ result }) => [result.runId, result.reportedAt.slice(0, 10), describeOutcome(result), result.name]),
    { flex: 3, style: (cell, _row, column) => column === 0 ? paint("cyan", cell) : column === 1 ? paint("dim", cell) : column === 2 && cell === "Not judged" ? paint("dim", cell) : cell },
  )}`);
  if (scan.reportsOnly.length > 0 && !needle) blocks.push(paint("dim", `${scan.reportsOnly.length} archive entries have a report but no result crucible can read; crucible check says why.`));
  if (tty()) {
    const more = shown.length < results.length ? "crucible list --all for every result · " : "";
    blocks.push(paint("dim", `${more}crucible result <run> for one · crucible help for every command`));
  }
  stdout.write(`${blocks.join("\n\n")}\n`);
}

/** Deletes each named run, its archive entry and run record both, after one confirmation. */
async function deleteCommand(refs: string[], flags: Flags): Promise<void> {
  const roots = storeRoots();
  const found = [...new Map(refs.map((ref) => findRun(ref, roots)).map((run) => [run.runId, run])).values()];
  // Deleting an archive entry takes its run record with it.
  const selections = found.map((run) => [run.entry ?? run.record!]);
  const planned = deleteEach(roots, selections, { dryRun: true });
  const refused = planned.flatMap((outcome, index) => "error" in outcome ? [`${found[index]!.runId}: ${outcome.error.message}`] : []);
  if (refused.length > 0) throw new UserError(refused.join("\n"), { hint: "Nothing was deleted." });
  for (const [index, run] of found.entries()) {
    const result = readResult(run);
    stdout.write(`${paint(["bold", "cyan"], run.runId)}  ${result?.name ?? ""}\n`);
    for (const path of (planned[index] as { deleted: string[] }).deleted) stdout.write(`  ${paint("dim", short(path))}\n`);
  }
  if (!flags.has("--yes") && !await confirm(`Delete ${found.length === 1 ? "this run" : `these ${found.length} runs`} for good?`, "Deleting")) {
    stdout.write("Nothing deleted.\n");
    return;
  }
  const outcomes = deleteEach(roots, selections);
  for (const [index, outcome] of outcomes.entries()) {
    if ("error" in outcome) printError(`${found[index]!.runId}: ${outcome.error.message}`);
    else stdout.write(`${done(`Deleted ${found[index]!.runId}`)}\n`);
  }
  if (outcomes.some((outcome) => "error" in outcome)) process.exitCode = 1;
}

async function checkCommand(targets: string[]): Promise<void> {
  const results = (targets.length > 0 ? targets : [pathsConfig().archiveRoot]).map(checkArchive);
  const problems = results.flatMap((result) => result.problems);
  for (const problem of problems) process.stderr.write(`${tty(process.stderr) ? paint("red", "✖ ", process.stderr) : ""}${problem}\n`);
  const entries = results.reduce((sum, result) => sum + result.entries, 0);
  const line = `Checked ${entries} entries; ${problems.length} problems.`;
  stdout.write(`${problems.length === 0 ? done(line) : line}\n`);
  if (problems.length > 0) process.exitCode = 1;
}

/**
 * What `start` checks before it launches anything, without a run: each
 * agent's CLI and credential, and the sandbox; and what the judge needs to
 * take screenshots: Chromium, and Playwright loading from its workspace. With no agents named, every
 * supported agent is checked and the command fails only when none is ready;
 * a named agent that is not ready fails it.
 */
async function doctorCommand(names: string[]): Promise<void> {
  const unknown = names.filter((name) => !(AGENTS as readonly string[]).includes(name));
  if (unknown.length > 0) throw new UserError(`Unknown agent: ${unknown.join(", ")}.`, { hint: `Choose from ${either([...AGENTS])}.` });
  const agents = (names.length > 0 ? names : [...AGENTS]) as AgentName[];
  const checks = await agentChecks(agents);
  const chromium = await chromiumProblem();
  const environment = [
    ...await harborChecks(),
    { name: "Chromium for screenshots", passed: !chromium, ...(chromium ? { detail: chromium } : {}) },
  ];
  for (const check of [...checks, ...environment]) {
    if (!tty()) {
      stdout.write(`${check.passed ? "ok  " : "FAIL"}  ${check.name}${check.detail ? `: ${check.detail}` : ""}\n`);
      continue;
    }
    stdout.write(`${check.passed ? paint("green", "✔") : paint("red", "✖")} ${check.name}\n`);
    if (check.detail) stdout.write(`${paint(check.passed ? "dim" : "red", wrap(check.detail, Math.min(columns(), 100), "  "))}\n`);
  }
  const ready = agents.filter((agent) => checks.filter((check) => check.name.startsWith(`${agent} `)).every((check) => check.passed));
  const agentsFail = names.length > 0 ? ready.length < agents.length : ready.length === 0;
  if (agentsFail || environment.some((check) => !check.passed)) process.exitCode = 1;
}

/** Every setting's value and where it came from: a default, the config file, or an environment variable. */
async function configCommand(): Promise<void> {
  const loaded = loadUserConfig();
  const value = (key: (typeof SETTINGS)[number]): string => {
    const found = key.split(".").reduce<unknown>((node, part) => (node as Record<string, unknown>)[part], loaded.values);
    return Array.isArray(found) ? (found.length > 0 ? found.join(", ") : "[]") : found === null ? "none" : String(found);
  };
  stdout.write(`Config file: ${loaded.file}${loaded.exists ? "" : " (not found; using defaults)"}\n\n`);
  stdout.write(`${table(["setting", "value", "source"], SETTINGS.map((key) => [key, value(key), loaded.sources[key]!]), {
    flex: 1,
    style: (cell, _row, column) => column === 0 ? paint("cyan", cell) : column === 2 && cell !== "default" ? paint("yellow", cell) : column === 2 ? paint("dim", cell) : cell,
  })}\n`);
}

/**
 * Frees the disk space of old archived runs once this run is safely archived.
 * The run's own result is already saved, so a failure here is reported and
 * does not fail it.
 */
async function pruneAfterArchive(runId: string): Promise<void> {
  try {
    const { count, bytes } = await pruneOldRuns(runId);
    if (count > 0) stdout.write(`Pruned ${count} ${count === 1 ? "run" : "runs"}, archived or never finished, older than ${AUTO_PRUNE_MIN_AGE_DAYS} days; ${formatBytes(bytes)} freed.\n`);
  } catch (error) {
    process.stderr.write(`crucible: pruning old runs failed: ${errorMessage(error)}\n`);
  }
}

/**
 * Sweeping up after archiving: a dry run prints what would go, --yes removes
 * it. Runs the archive does not hold are kept unless --older-than asks for them.
 */
async function pruneCommand(_args: string[], flags: Flags): Promise<void> {
  let olderThanDays: number | undefined;
  if (flags.has("--older-than")) {
    const days = Number(flags.get("--older-than"));
    if (!Number.isFinite(days) || days < 0) throw new UserError("--older-than needs a number of days.");
    olderThanDays = days;
  }
  const candidates = await pruneCandidates(olderThanDays);
  if (candidates.length === 0) {
    stdout.write("Nothing to prune.\n");
    return;
  }
  const total = candidates.reduce((sum, candidate) => sum + candidate.bytes, 0);
  if (!flags.has("--yes")) {
    stdout.write(`${table(["run", "created", "state", "archived", "size"], candidates.map((candidate) =>
      [candidate.runId, candidate.createdAt.slice(0, 10), candidate.state, candidate.archived ? "yes" : "no", formatBytes(candidate.bytes)]), {
      style: (cell, _row, column) => column === 0 ? paint("cyan", cell) : column === 3 && cell === "no" ? paint("yellow", cell) : cell,
    })}\n`);
    stdout.write(`${candidates.length} runs, ${formatBytes(total)} would be freed. Re-run with --yes to remove them.\n`);
    return;
  }
  for (const candidate of candidates) {
    await pruneRun(candidate);
    stdout.write(`Removed ${candidate.runId} (${formatBytes(candidate.bytes)})\n`);
  }
  stdout.write(`${done(`Pruned ${candidates.length} runs, ${formatBytes(total)} freed.`)}\n`);
}

/** What a capture produced, in one line: how many pages per arm, or why none. */
function describeCapture(index: ShotIndex): string {
  if (index.skipped) return `No pictures taken: ${index.skipped}`;
  const counted = Object.entries(index.arms).map(([label, shots]) => `${label} ${shots.length}`).join(", ");
  return `Captured pages: ${counted}`;
}

async function confirm(question: string, action: string): Promise<boolean> {
  if (!stdin.isTTY) throw new UserError(`${action} needs an interactive confirmation or --yes.`);
  const prompt = createInterface({ input: stdin, output: stdout });
  try {
    return (await prompt.question(`${question} [y/N] `)).trim().toLocaleLowerCase() === "y";
  } finally {
    prompt.close();
  }
}

main(process.argv.slice(2)).catch((error) => {
  printError(errorMessage(error), error instanceof UserError ? error.hint : undefined);
  process.exitCode = error instanceof UserError ? error.exitCode : 1;
});

