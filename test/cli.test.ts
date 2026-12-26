import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { access, chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { producerOf } from "../src/run.js";
import { appendRunEvent, claimRunner, readRunState, setRunState, updateProducer } from "../src/state.js";
import { waitStatus } from "../src/status.js";
import type { PathsConfig } from "../src/types.js";
import { tempDirectory } from "./support/files.js";
import { judgedResult } from "./support/results.js";
import { prepareFixture } from "./support/run.js";
import { prepareUnjudged } from "./support/unjudged.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const execFileAsync = promisify(execFile);

function runEnvironment(paths: PathsConfig) {
  return { CRUCIBLE_CONFIG: "/dev/null", CRUCIBLE_RUNS_ROOT: paths.runRoot, CRUCIBLE_TEMP_ROOT: paths.tempRoot, CRUCIBLE_ARCHIVE_ROOT: paths.archiveRoot };
}

async function crucible(args: string[], env: NodeJS.ProcessEnv, cwd: string) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], { env: { ...process.env, ...env }, cwd });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code: number; stdout: string; stderr: string };
    return { code: failed.code, stdout: failed.stdout, stderr: failed.stderr };
  }
}

test("init writes the starter experiment once and refuses to overwrite it", async (t) => {
  const root = await tempDirectory(t, "crucible-cli-");
  const first = await crucible(["init"], {}, root);
  assert.equal(first.code, 0, first.stderr);
  assert.match(await readFile(join(root, "experiment.yaml"), "utf8"), /^name: /);
  const second = await crucible(["init"], {}, root);
  assert.notEqual(second.code, 0);
  assert.match(second.stderr, /already exists/);
});

test("check fails on a broken entry, and config and list read the configured roots", async (t) => {
  const root = await tempDirectory(t, "crucible-cli-");
  await mkdir(join(root, "archive", "broken"), { recursive: true });
  await writeFile(join(root, "archive", "broken", "README.md"), "A note.\n");
  await mkdir(join(root, "archive", "_experiments", "castle-peak-visual"), { recursive: true });
  await writeFile(join(root, "config.yaml"), `archiveRoot: ./archive\nrunsRoot: ./runs\n`);
  // Blank overrides are ignored, so a caller's own CRUCIBLE_*_ROOT cannot leak in.
  const env = { CRUCIBLE_CONFIG: join(root, "config.yaml"), CRUCIBLE_ARCHIVE_ROOT: "", CRUCIBLE_RUNS_ROOT: "" };

  const check = await crucible(["check"], env, root);
  assert.equal(check.code, 1);
  assert.match(check.stderr, /broken: Missing file: result\.json/);
  assert.match(check.stdout, /Checked 1 entries; 2 problems/);
  assert.doesNotMatch(check.stderr, /_experiments/, "an underscore folder is not an entry");

  const missing = await crucible(["check", join(root, "nowhere"), join(root, "config.yaml")], env, root);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /nowhere: does not exist/);
  assert.match(missing.stderr, /config\.yaml: not a folder/);

  const config = await crucible(["config"], env, root);
  assert.match(config.stdout, new RegExp(`archiveRoot +${join(root, "archive")} +config file`));
  assert.match(config.stdout, /skills\.root .* default/);

  const list = await crucible(["list", "--json"], env, root);
  assert.equal(JSON.parse(list.stdout).root, join(root, "archive"));
});

test("a second detached command cannot replace the original runner or write its log", async (t) => {
  const { run, paths, root } = await prepareFixture(t);
  const env = runEnvironment(paths);
  const original = await claimRunner(run.runDir, "start");
  for (const command of ["run", "start", "judge"]) {
    const duplicate = await crucible([command, run.runId, "--detach"], env, root);
    assert.equal(duplicate.code, 2, duplicate.stderr);
    assert.match(duplicate.stderr, /already marked running/);
    assert.deepEqual(await readRunState(run.runDir), original);
  }
  await assert.rejects(access(join(run.runDir, "runner.log")), { code: "ENOENT" });
});

test("two simultaneous detached restarts of finished producers leave one runner to report and archive", { timeout: 10_000 }, async (t) => {
  const { run, paths, root } = await prepareUnjudged(t, { "result.txt": "saved" });
  for (const id of Object.keys(run.assignment.arms)) await updateProducer(run.runDir, id, { state: "complete" });
  await setRunState(run.runDir, "stopped");
  const launch = () => crucible(["run", run.runId, "--detach"], runEnvironment(paths), root);
  const attempts = await Promise.all([launch(), launch()]);
  const { ending, ok } = await waitStatus([run], 25);
  const log = await readFile(join(run.runDir, "runner.log"), "utf8");
  assert.deepEqual(attempts.map(({ code }) => code).sort(), [0, 2], log);
  assert.equal(ok, true, ending);
  assert.equal((await readRunState(run.runDir)).state, "reported", log);
  assert.match(log, /Archive:/);
});

test("--detach hands the command to a background process that writes to the run's log", async (t) => {
  const { run, paths, root } = await prepareFixture(t);
  const env = runEnvironment(paths);
  const log = join(run.runDir, "runner.log");

  const launched = await crucible(["judge", run.runId, "--detach"], env, root);
  assert.equal(launched.code, 0, launched.stderr);
  assert.match(launched.stdout, new RegExp(`Running ${run.runId} in the background \\(pid \\d+\\)`));
  assert.ok(launched.stdout.includes(`Log: ${log}\n`));
  assert.ok(launched.stdout.includes(`crucible status ${run.runId} --watch`));
  // The background process is the run's runner at once, so a wait started now finds it driven.
  const pid = Number(/pid (\d+)/.exec(launched.stdout)![1]);
  assert.equal(JSON.parse(await readFile(join(run.runDir, "state.json"), "utf8")).runner.pid, pid);

  // The background process runs the same command without --detach. This run
  // has no outputs yet, so it stops at once, and says why in the log.
  const deadline = Date.now() + 10_000;
  let written = "";
  while (!written.includes("crucible: Run must have complete outputs") && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    written = await readFile(log, "utf8").catch(() => "");
  }
  assert.match(written, new RegExp(`crucible judge ${run.runId}\n`));
  assert.match(written, /crucible: Run must have complete outputs before judging; current state is prepared/);

  const status = await crucible(["status", run.runId, "--detach"], env, root);
  assert.equal(status.code, 2);
  assert.match(status.stderr, /crucible status has no option --detach\.\n  It takes --watch, -w, --wait or --json\./);
});

test("a mistyped command, option or argument count exits 2 with a suggestion, and -h works anywhere", async (t) => {
  const root = await tempDirectory(t, "crucible-cli-");
  const typo = await crucible(["lst"], {}, root);
  assert.equal(typo.code, 2);
  assert.match(typo.stderr, /Unknown command lst\.\n  Did you mean crucible list\?/);

  const option = await crucible(["prune", "--yse"], {}, root);
  assert.equal(option.code, 2);
  assert.match(option.stderr, /Did you mean --yes\?/);

  const missing = await crucible(["stop"], {}, root);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /crucible stop needs <run>\.\n  Usage: crucible stop <run>/);

  const value = await crucible(["archive", "ab-00000001", "--to"], {}, root);
  assert.equal(value.code, 2);
  assert.match(value.stderr, /--to needs a dir/);

  const page = await crucible(["show", "-h"], {}, root);
  assert.equal(page.code, 0);
  assert.match(page.stdout, /Usage\n  crucible show \[run\] \[arm\] \[page\]/);
  assert.match((await crucible(["help"], {}, root)).stdout, /Watch and read results\n/);
});

test("runs are found by any unique start of their ID, in the run records and the archive", async (t) => {
  const root = await tempDirectory(t, "crucible-cli-");
  const env = { CRUCIBLE_CONFIG: "/dev/null", CRUCIBLE_ARCHIVE_ROOT: join(root, "archive"), CRUCIBLE_RUNS_ROOT: join(root, "runs") };
  const archive = async (name: string, result: ReturnType<typeof judgedResult>) => {
    await mkdir(join(root, "archive", name), { recursive: true });
    await writeFile(join(root, "archive", name, "result.json"), JSON.stringify(result));
    await writeFile(join(root, "archive", name, "report.html"), "<!doctype html>");
  };
  await archive("older", judgedResult({ runId: "ab-1c627201", name: "Older question", reportedAt: "2026-01-01T00:00:00Z" }));
  await archive("newer", judgedResult({ runId: "ab-1c6299aa", name: "Newer question", reportedAt: "2026-02-01T00:00:00Z", totals: { a: 5, b: 7 }, warnings: ["One arm timed out."] }));

  const ambiguous = await crucible(["result", "1c6"], env, root);
  assert.equal(ambiguous.code, 2);
  assert.match(ambiguous.stderr, /1c6 matches 2 runs\.\n  Name one by its ID:\n  ab-1c627201  2026-01-01  Older question\n  ab-1c6299aa/);
  assert.match((await crucible(["delete", "1c6"], env, root)).stderr, /1c6 matches 2 runs\.\n  Give more of the ID: ab-1c627201 or ab-1c6299aa\./);

  const one = await crucible(["result", "AB-1C627"], env, root);
  assert.equal(one.code, 0, one.stderr);
  assert.match(one.stdout, /^Older question\nab-1c627201 · 2026-01-01/);
  assert.match(one.stdout, /a won by 2\.00/);
  assert.match(one.stdout, /criterion +weight +a +b\nclarity +1 +8 +6\ntotal +8\.00 +6\.00/);

  const newest = await crucible(["result"], env, root);
  assert.match(newest.stdout, /^Newer question/);
  assert.match(newest.stdout, /1 warning\n  - One arm timed out\./);
  assert.equal(JSON.parse((await crucible(["result", "1c629", "--json"], env, root)).stdout).runId, "ab-1c6299aa");

  const nowhere = await crucible(["result", "ffff"], env, root);
  assert.equal(nowhere.code, 2);
  assert.match(nowhere.stderr, /No run ffff\./);
  const pruned = await crucible(["status", "1c627"], env, root);
  assert.equal(pruned.code, 2);
  assert.match(pruned.stderr, /ab-1c627201's run record was pruned/);

  const listed = await crucible(["list", "newer"], env, root);
  assert.match(listed.stdout, /ab-1c6299aa +2026-02-01 +b won by 2\.00 +Newer question/);
  assert.doesNotMatch(listed.stdout, /Older question/);
  assert.equal((await crucible(["list", "zzz"], env, root)).code, 2);

  const board = await crucible(["status"], env, root);
  assert.match(board.stdout, /^Nothing is running\./);
  assert.deepEqual(JSON.parse((await crucible(["status", "--json"], env, root)).stdout).runs, []);
  assert.match(board.stdout, /Last finished: Newer question, .* ago \(crucible result 1c62\)/);

  // Words in the name work for reading. Several matches are listed for an agent to choose from.
  assert.match((await crucible(["result", "older"], env, root)).stdout, /^Older question/);
  assert.match((await crucible(["older", "question"], env, root)).stdout, /^Older question/, "without a command, a finished run prints its result");
  const several = await crucible(["show", "question"], env, root);
  assert.equal(several.code, 2);
  assert.match(several.stderr, /question matches 2 runs\.\n  Name one by its ID:\n  ab-1c6299aa  2026-02-01  Newer question\n  ab-1c627201/);
  // A command that changes a run takes its ID alone.
  assert.match((await crucible(["delete", "older", "--yes"], env, root)).stderr, /No run older\./);

  // Without a terminal to ask in, delete needs --yes, and then removes the entry.
  const unasked = await crucible(["delete", "1c627"], env, root);
  assert.equal(unasked.code, 2);
  await access(join(root, "archive", "older"));
  const deleted = await crucible(["delete", "1c627", "--yes"], env, root);
  assert.equal(deleted.code, 0, deleted.stderr);
  assert.match(deleted.stdout, /Deleted ab-1c627201/);
  await assert.rejects(access(join(root, "archive", "older")));
});

test("series reads the archive, so pruned runs still count", async (t) => {
  const root = await tempDirectory(t, "crucible-cli-");
  const env = { CRUCIBLE_CONFIG: "/dev/null", CRUCIBLE_ARCHIVE_ROOT: join(root, "archive"), CRUCIBLE_RUNS_ROOT: join(root, "runs") };
  for (const [name, runId, totals] of [["one", "ab-00000011", { a: 8, b: 6 }], ["two", "ab-00000012", { a: 5, b: 7 }]] as const) {
    await mkdir(join(root, "archive", name), { recursive: true });
    await writeFile(join(root, "archive", name, "result.json"), JSON.stringify(judgedResult({ runId, series: "pair", totals })));
  }
  const series = await crucible(["series", "pair"], env, root);
  assert.equal(series.code, 0, series.stderr);
  assert.match(series.stdout, /2 runs: a 1 · b 1\./);
  const typo = await crucible(["series", "piar"], env, root);
  assert.equal(typo.code, 2);
  assert.match(typo.stderr, /Did you mean pair\?/);
});

test("show opens the report, or serves an arm's output and opens the page that stands for it", async (t) => {
  const root = await tempDirectory(t, "crucible-cli-");
  // A stand-in for macOS open, so the test records what would open instead of opening it.
  await mkdir(join(root, "bin"));
  await writeFile(join(root, "bin", "open"), `#!/bin/sh\necho "$1" >> "${join(root, "opened")}"\n`);
  await chmod(join(root, "bin", "open"), 0o755);
  const env = { CRUCIBLE_CONFIG: "/dev/null", CRUCIBLE_ARCHIVE_ROOT: join(root, "archive"), CRUCIBLE_RUNS_ROOT: join(root, "runs"), PATH: `${join(root, "bin")}:${process.env.PATH}` };
  const entry = join(root, "archive", "pages");
  await mkdir(join(entry, "outputs", "a", "more"), { recursive: true });
  await writeFile(join(entry, "result.json"), JSON.stringify(judgedResult({ runId: "ab-00000021" })));
  await writeFile(join(entry, "report.html"), "<!doctype html>");
  await writeFile(join(entry, "outputs", "a", "about.html"), "<p>about</p>");
  await writeFile(join(entry, "outputs", "a", "index.html"), "<p>home</p>");
  await writeFile(join(entry, "outputs", "a", "more", "deep.svg"), "<svg/>");

  const report = await crucible(["show", "00000021"], env, root);
  assert.equal(report.code, 0, report.stderr);
  assert.equal((await readFile(join(root, "opened"), "utf8")).trim(), join(entry, "report.html"));

  const wrongArm = await crucible(["show", "00000021", "aa"], env, root);
  assert.equal(wrongArm.code, 2);
  assert.match(wrongArm.stderr, /has no arm aa\.\n  Did you mean a\?/);

  const served = spawn(process.execPath, [CLI, "show", "00000021", "a"], { env: { ...process.env, ...env }, cwd: root });
  t.after(() => served.kill("SIGKILL"));
  const line = await new Promise<string>((resolve, reject) => {
    let out = "";
    served.stdout.on("data", (chunk) => {
      out += chunk;
      if (out.includes("Ctrl-C")) resolve(out);
    });
    served.on("exit", () => reject(new Error(`show exited: ${out}`)));
  });
  const url = line.match(/at (http:\/\/127\.0\.0\.1:\d+\/\S+)/)![1]!;
  assert.match(url, /\/index\.html$/, "index.html stands for the arm, before about.html");
  assert.match(line, /Also: about\.html, more\/deep\.svg/);
  assert.equal(await (await fetch(url)).text(), "<p>home</p>");
  const exited = new Promise((resolve) => served.once("exit", resolve));
  served.kill("SIGINT");
  assert.equal(await exited, 0);
});

test("logs prints the end of a detached run's log", async (t) => {
  const { run, paths, root } = await prepareFixture(t);
  const env = runEnvironment(paths);
  const none = await crucible(["logs"], env, root);
  assert.equal(none.code, 2);
  assert.match(none.stderr, /has no runner\.log\.\n  Only a run started with --detach writes one\./);
  await writeFile(join(run.runDir, "runner.log"), Array.from({ length: 50 }, (_, index) => `line ${index + 1}`).join("\n") + "\n");
  const logs = await crucible(["logs", run.runId.slice(3, 8)], env, root);
  assert.equal(logs.code, 0, logs.stderr);
  assert.match(logs.stdout, /^line 11\n[\s\S]*line 50\n$/);
});

test("logs with an arm prints what its agent did, and plan marks what the experiment left unsaid", async (t) => {
  const { run, paths, root } = await prepareFixture(t);
  const env = runEnvironment(paths);
  const early = await crucible(["logs", run.runId, "without"], env, root);
  assert.equal(early.code, 2);
  assert.match(early.stderr, /without-candidate-skill has not started/);

  const id = producerOf(run.assignment, "without-candidate-skill");
  const block = (type: string, content: object, parent: string | null = null) => JSON.stringify({ type, parent_tool_use_id: parent, message: { content: [content] } });
  await mkdir(join(run.runDir, "producers", id), { recursive: true });
  await writeFile(join(run.runDir, "producers", id, "stdout.jsonl"), [
    JSON.stringify({ type: "system" }),
    block("assistant", { type: "text", text: "I'll look first." }),
    block("assistant", { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls\n-la", description: "List files" } }),
    block("user", { type: "tool_result", tool_use_id: "t1", content: "index.js" }),
    block("assistant", { type: "tool_use", id: "t2", name: "Read", input: { file_path: "/a.png" } }, "t0"),
    block("user", { type: "tool_result", tool_use_id: "t2", is_error: true, content: "No such file" }, "t0"),
  ].join("\n") + "\n");
  await updateProducer(run.runDir, id, { state: "complete", startedAt: "2026-01-01T00:00:00.000Z" });
  await appendRunEvent(run.runDir, { time: "2026-01-01T00:03:20.000Z", producer: id, kind: "tool.started", nativeId: "t1" });
  const logs = await crucible(["logs", run.runId, "without"], env, root);
  assert.equal(logs.code, 0, logs.stderr);
  assert.equal(logs.stdout, [
    "         I'll look first.",
    "     3m  Bash: ls -la",
    "     3m  │ Read: /a.png",
    "     3m  │ failed: No such file",
    "",
  ].join("\n"));
  assert.match((await crucible(["logs", run.runId, id, "--full"], env, root)).stdout, /index\.js/, "a producer ID names its arm, and --full prints results");

  await writeFile(join(run.runDir, "experiment.yaml"), "name: fixture\nskills: {environment: clean}\n");
  const plan = await crucible(["plan", "fixture"], env, root);
  assert.equal(plan.code, 0, plan.stderr);
  assert.match(plan.stdout, /Prompt, the same for every arm\n  improve\n/);
  assert.match(plan.stdout, /environment  clean\n/);
  assert.match(plan.stdout, /skills       candidate-skill\n/);
  assert.match(plan.stdout, /stopped after  1s per arm \(default\)/);
  assert.match(plan.stdout, /1\. quality/, "the whole rubric");
});

test("compare serves every arm on one page, and blind letters stay put and need --key to explain", async (t) => {
  const root = await tempDirectory(t, "crucible-cli-");
  await mkdir(join(root, "bin"));
  await writeFile(join(root, "bin", "open"), "#!/bin/sh\n");
  await chmod(join(root, "bin", "open"), 0o755);
  const env = { CRUCIBLE_CONFIG: "/dev/null", CRUCIBLE_ARCHIVE_ROOT: join(root, "archive"), CRUCIBLE_RUNS_ROOT: join(root, "runs"), PATH: `${join(root, "bin")}:${process.env.PATH}` };
  const entry = join(root, "archive", "pages");
  for (const arm of ["a", "b"]) {
    await mkdir(join(entry, "outputs", arm), { recursive: true });
    await writeFile(join(entry, "outputs", arm, "index.html"), `<p>from ${arm}</p>`);
  }
  await writeFile(join(entry, "result.json"), JSON.stringify(judgedResult({ runId: "ab-00000031", name: "Secret winner" })));

  const key = await crucible(["compare", "0000003", "--key"], env, root);
  assert.equal(key.code, 0, key.stderr);
  const arms = Object.fromEntries([...key.stdout.matchAll(/^([AB]) +([ab]) /gm)].map(([, letter, arm]) => [letter, arm]));
  assert.deepEqual(Object.values(arms).sort(), ["a", "b"]);

  const served = spawn(process.execPath, [CLI, "compare", "0000003", "--blind"], { env: { ...process.env, ...env }, cwd: root });
  t.after(() => served.kill("SIGKILL"));
  const out = await new Promise<string>((resolve, reject) => {
    let text = "";
    served.stdout.on("data", (chunk) => { text += chunk; if (text.includes("Serving")) resolve(text); });
    served.on("exit", () => reject(new Error(`compare exited: ${text}`)));
  });
  const page = await (await fetch(/at (http:\S+)/.exec(out)![1]!)).text();
  assert.doesNotMatch(page, /Secret winner|outputs|>a<|>b</, "nothing on the page names an arm");
  const frames = [...page.matchAll(/<iframe src="([^"]+)" title="([AB])"/g)];
  assert.equal(frames.length, 2);
  for (const [, url, letter] of frames) assert.equal(await (await fetch(url!)).text(), `<p>from ${arms[letter!]}</p>`);
});
