# Changelog

## 0.2.0 (unreleased)

The first public release.

- All agent CLIs run in disposable Linux guests through Harbor and Apple Container. A shared concurrency limit queues work before creating guests; native automatic permission review runs inside the guest boundary (Codex approve-for-me, Claude auto, Cursor auto-review). Existing credential broker authentication remains on the host.
- By default, as many guests run at once as fit in half of the Mac's memory, instead of always 2, and each guest gets 3 GiB instead of 4. `runtime` still sets both per experiment. A run whose concurrency differs from the one at work now waits for it, where it used to fail.
- Arms can override the task prompt and receive their own frozen input files or directories, including reference pictures. Effective prompts and input names are recorded with revealed results.
- Output collection no longer fails when an agent leaves a Python virtualenv, an absolute or escaping link, or a pipe in its workspace. The copy leaves those out and the report lists them.
- The default timeout is 6 hours for producers and the judge alike, up from 120 and 30 minutes. It only catches an agent that has gone wrong. A Codex or Cursor login still needs to last about two hours at the start, not the whole timeout.
- Every Claude arm can start subagents. An arm without a frozen definition, such as a clean one, used to lose the Task tool, so a skill that asked for a fresh reviewer could not get one.
- Names that differ only in case, such as the two links in Debian 12's `libcharls2`, no longer fail the copy to a Mac: one is copied and the report lists the others. When files still cannot be unpacked, the error gives the reason and they are kept in `uncollected.tar` beside the producer's logs.
- `run`, `start`, and `judge` take `--detach`. The command continues in the background, in its own session, and writes its output to `runner.log` in the run directory. A closed terminal or agent session no longer takes the credential brokers, and with them every running agent, down. `crucible run <run-id>` continues a prepared run.
- Folders in the archive root whose names start with an underscore, such as `_experiments/`, are not archive entries. `check`, `list`, and `prune` skip them.
- `crucible status` shows which guests hold a slot in the Mac-wide pool and which wait for one, so a queued producer no longer looks idle.
- An arm may set `estimate`, how long it should take. When arms wait for a guest slot, the longest starts first and a judge goes ahead of them all, across every run on the Mac, so a long arm is no longer left to run alone at the end.
- A producer the environment failed is relaunched once automatically, after a pause and once the network is back: a guest that would not boot or run a command, a setup command that failed on a network error, or a 5xx or broken request from the model API or gateway. The report names each relaunch.
- Claude Code no longer sits idle for up to two hours after its final answer because a server it started is still running. Crucible ends it after a minute, counts it as complete and leaves the wait out of its time. Background work that will bring the agent back, such as a build or a subagent, is still waited for. Producers and judges are now also told to stop their servers before they answer.
- The runner, not each guest's worker, keeps the Mac awake, so a pause between producers no longer lets it sleep and strand the rest of the run in dark wakes.
- A guest that will not stop is killed instead, and a guest that cannot be cleaned up no longer ends the runner. `crucible status` calls a running run whose runner process has died `dead`.
- A screenshot index entry without `artifact` is a label, not a path: archiving no longer fails on a label such as "Viewer – first photo (46.jpg)".
- When the provider's connection breaks mid-reply, the credential broker breaks the agent's connection too, instead of ending the reply cleanly. A cut-short compressed reply used to stop Claude Code with "ZlibError fetching"; it now sees a lost connection and retries.
- The CLI reads like a tool for people as well as agents. In a terminal its output is coloured and fits the window; in a pipe it stays plain. Each command has a help page (`crucible help <command>` or `-h`), and a mistyped command or option suggests the one meant and exits 2. A run is named by any unique start of its ID, such as `1c62`, or, when only reading, by words from its name. `completions/` has Tab completion for zsh.
- `crucible` alone lists the runs at work, the runs not archived, and the 12 newest results with their outcomes; `list` takes a filter word and `--all`.
- `crucible status` with no run shows every run at work, and `--watch` redraws in place and rings when the work is done. It names arms by their labels and shows each one's time, its VM's memory against the limit, and the last thing it did. A run that broke off in the last day is listed with the command that carries it on. The timeout shows only when an arm is near it.
- `status --json` has one shape, with or without a run: `runs`, `attention`, `guests` and `lastFinished`.
- Results record each arm's peak memory, and its cost when the agent reports one, which Claude Code does.
- `crucible plan <run>` prints every setting of a prepared run, with full prompts and rubric, and marks the defaults.
- `crucible compare` opens the outputs of one or more runs side by side, live, and `--blind` hides which arm made each. It and `show` say when a page asks for a file that is not there.
- `crucible logs <run> <arm>` prints what that arm's agent, or the judge, did.
- `crucible status <run...> --wait` blocks without output until nothing drives the runs, then prints the status and how long it waited, and exits 1 if the run needs a hand. It also returns when an agent stalls. An agent that starts a run waits with this and no longer polls `--json` in a loop of its own. A detached `run`, `start` or `judge` counts as driving the run from the moment the command returns.
- The prune after a run, and `crucible prune`, also take runs that never finished — prepared, produced, failed, or stopped — once they are more than 7 days old. A run something still drives is never pruned.
- New commands: `result` prints a result in the terminal, `show` opens a report or serves one arm's output live, and `delete` deletes runs, archive entry and run record both.
- Runtime setup pins Harbor and builds the guest image. `sandbox: false` and host `nodeModules` sharing now give explicit migration errors.

- `crucible run` prepares, produces, judges, reports, and archives an experiment in one command. Each step also has its own command.
- One to ten arms per run, varying a candidate skill, a skill variant, a model, an effort level, an agent (Claude Code, Codex, or Cursor), a skill environment, or a tool (settings file, environment variables, setup command, MCP servers).
- Each guest receives only its assigned frozen files, with no mounted host checkout, home directory, or sibling arm. The judge gets a separate guest containing anonymized outputs. The broker substitutes provider credentials for stand-in tokens on supported API routes; existing cloud-provider and Cursor API-key exceptions remain documented in CREDENTIALS.md.
- A blinded judge that screenshots and scores the outputs against a rubric, or `judge: none` to produce and capture the arms without a verdict. Pictures are full height but never wider than the viewport, image outputs are pictured centred and large, and an output that never renders is archived with the judge's reason in place of a picture. A reported run can be judged again until it is cleaned.
- `crucible init`, `plan`, `doctor`, `config`, `status`, `list`, `result`, `show`, `compare`, `logs`, `series`, `check`, `delete`, `prune`, and `clean`. There is no dashboard: the CLI shows runs and results in the terminal, and the browser only for reports and outputs.
- An agent skill in `skills/crucible` for Claude Code, Codex, and Cursor Agent.
