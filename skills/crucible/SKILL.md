---
name: crucible
description: Run a blinded A/B test of coding-agent skills, models, effort levels, harnesses (Claude Code, Codex, Cursor), or tools hooked into the agent, with the Crucible CLI. Use when the user invokes /crucible or asks whether a skill, tool, or model actually improves the result.
---

# A/B test with Crucible

`crucible` runs one to ten agents ("arms") on the same copied project and task, each in a disposable Linux VM. An arm can carry a candidate skill, a different model or effort, a different agent CLI, or a tool setup. An independent judge then compares the outputs under anonymous letters and scores them against a rubric.

The documentation sits next to the `crucible` executable, in `dirname "$(readlink -f "$(command -v crucible)")"`. Before writing an experiment, read `README.md`, `docs/experiments.md` (every field), and `example.yaml` there. Do not reconstruct the format from memory.

## Set up

Before setting anything up, check whether the work needs a graphics card. Arms and the judge run in Linux VMs without one, so WebGL, Blender and local models all run on a few CPU cores. Light three.js or canvas work is fine. For very heavy GPU work, such as path-traced renders, light baking, large real-time scenes, video or model training, advise the user against Crucible: runs take hours, agents may hold back because they see their own work running slowly, and the result may not match a machine with a GPU. Say so and suggest running the comparison directly on a machine with one, or a lighter version of the task. If the user still wants the run, go ahead and repeat this limit with the result.

For browser-heavy 3D, start with `runtime.memoryMb: 8192` per guest. Take captures sequentially and close each browser before opening the next. See `docs/runtime.md` for sizing and concurrency.

1. Run `crucible doctor`. It checks the Harbor runtime, agent image, provider logins, and screenshot prerequisites. Follow its runtime setup instructions if needed. If a credential is missing, point the user to `CREDENTIALS.md` in the repository. If Chromium is missing, run the `npm run setup:browsers` command the check prints.
2. Run `crucible config` to see the user's defaults (skills root, shared folders, exclusions, storage roots). An experiment only states what differs.
3. Run `crucible init <path>` to write a starter experiment file, then edit it for the user's question:
   - The arms. The first is the one the others are compared against. Vary one thing per arm: a candidate skill, a `producer` override (model, effort, or agent), an `environment`, or a tool (`settings`, `env`, `setup`, `mcpServers`).
   - An `estimate` per arm, such as `40m`, when there are more arms than `runtime.concurrency` or another run is at work. Longer arms start first. Base it on earlier runs of similar arms when there are any.
   - An explicit `source.include` allowlist.
   - The same agent, model and effort for every arm, unless that is the variable. An arm that changes agent also sets a model and effort that agent accepts.
   - No `timeout`, unless the user asks for one. The 6h default is a safety net for an agent that hangs, and a shorter one cuts off good work.
   - A rubric written before any producer starts, and a judge. Use `judge: none` only when the user wants to see the outputs without a ranking.

Keep the task as plain as the user's own request. A task that spells out quality criteria measures the prompt, not the skill. VM isolation is required; `sandbox: false` is rejected. Native automatic permission review is enabled. Tasks and setup commands run on Linux, so do not depend on host executables or host `node_modules`. Never modify or move the live candidate; the runner works from copies.

If `prepare` stops because a baseline skill or project file names a candidate, add that skill to `skills.exclude` or trim `source.include`, then prepare again.

## Show the configuration

Nothing starts before the user has seen every setting. Run `crucible prepare <experiment.yaml>`, which freezes the inputs without starting an agent, then read `resolved-config.json` in the run directory, the rubric, and the frozen candidates. Print all of it in a message, since the user may not see tool output:

- each arm: its label, its full prompt word for word, agent, model, effort, skill environment, the skills and subagents it gets, estimate, and any settings, variables, setup command, MCP servers, or input files;
- the judge: agent, model, effort, and the full rubric with its weights;
- every limit: the producer and judge timeouts, and any time budget, round limit, or stopping rule inside a prompt, skill, or subagent definition. Read those files for them; the config does not show them;
- the source files, concurrency, CPUs, memory, series, archive, and cleanup.

Mark each value as the user's, a default, or your choice, and list your choices first with a reason each. Point out where one instruction overrides or conflicts with another. Then wait for the user's go-ahead, unless they have already told you to start without it. If a setting changes afterwards, print what changed before starting.

## Run and watch

Start `crucible run <run-id> --detach` with the prepared run. It prints a log path and returns; a background process then runs the producers, judges, reports, and archives. Always detach: the agents' credentials go through the runner process, so a runner tied to your session would fail every producer when the session ends. If the run does not start, read the log it printed.

Then run `crucible status <run-id> --wait` in the background. It prints nothing until the run ends or an agent stalls, then prints the status and how long it waited, and exits 1 when the run failed, stopped, died or stalled. Tell the user what it printed, with the times it measured and never an estimate. If it returned for a stall, say which arm and wait again: the second wait sits through that stall to the end. Do not write a polling loop of your own. A run passes through moments with no agent at work that are not its end, such as the gap between the producers and the judge, and `--wait` knows them.

If the user asks how it is going, answer from `--json`, not from memory. If a run is active, follow it with `status`. After a failed or stopped producer phase, `crucible run <run-id> --detach` reuses completed arms, relaunches only unfinished ones, audits the results and continues the experiment. Use `start` instead to stop after the audit. Detach `crucible judge <run-id>` the same way. Use `crucible stop <run-id>` rather than killing processes; it stops the judge as well as producers. If the user wants to watch themselves, point them to `crucible status --watch`, and once it finishes to `crucible result <run-id>` and `crucible show <run-id> [arm]`.

## Report the result

Read `result.json` for the numbers and `report.md` for the judge's reasoning. Give the user the path to `report.html` and summarize:

- whether the candidate helped, hurt, or made no clear difference, with criterion-level evidence;
- time and tokens per arm, leaving unavailable values unavailable;
- every warning the report lists;
- the judge's guess at which arm was the control, and its confidence;
- whether the quality change justifies the extra time and tokens.

The judge is blinded by procedure only. Style, structure, and naming can still reveal which output is which. One run is one sample per arm. When the decision matters, repeat the experiment with the same `series` and quote `crucible series <name>`.

For a run with `judge: none`, report what each arm produced, its time and tokens, and its warnings. Do not name a winner.
