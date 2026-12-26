<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/logo/lockup-dark.svg">
    <img alt="Crucible" src="brand/logo/lockup-light.svg" height="48">
  </picture>
</h1>

Crucible lets your coding agent run blinded A/B tests on your own tasks. Ask it to compare skills, models, prompts, or reference inputs across Claude Code, Codex, and Cursor Agent. It sets up the experiment, monitors the runs, and reports the results; you read the verdict in the terminal and open each output yourself, with scores, time, cost, and memory.

Each variation, called an **arm**, works on a separate copy of your project. An independent judge scores anonymous outputs against your rubric before Crucible reveals which arm made each one. You can also skip the judge and inspect the results yourself.

## Ask your agent

Give your agent the [Crucible skill](skills/crucible/SKILL.md), then describe what you want to learn:

> Test whether my writing skill improves this draft. Use the same model and prompt with and without the skill, and show me both outputs with their time and token usage.

> Have Claude, Codex, and Cursor each generate two SVG icons from this brief. Keep the task tiny and skip the judge; I want to compare them myself.

> Test this task with and without the reference picture. Repeat each condition three times.

Your agent writes the experiment and scoring rubric, runs Crucible, checks progress and failures, and brings back the report. The agents being tested receive separate copies of the project and assigned context. A separate judge scores the outputs without seeing their arm labels. You can follow the runs yourself at any point with `crucible status -w`.

For a first run, ask it to use `examples/first-test/experiment.yaml`. It compares a pelican-on-a-bicycle SVG from Sonnet at low and high effort and Opus at low effort. One run is only one sample; ask for repeated runs when the decision matters.

## What you can test

- A skill against no skill, or two versions of the same skill.
- Different agents, models, effort levels, prompts, or tasks.
- A reference picture or other input given to only some arms.
- Clean environments against your usual skills and subagents.
- Tool setups, including hooks, MCP servers, and setup commands.

Tests can produce Markdown, SVGs, web pages, slide decks, or interactive 3D scenes. Each report shows the captures side by side, and `crucible compare` opens the outputs themselves side by side, running live, under letters if you want to judge them blind. Every run saves a report with each arm's time, tokens and peak memory, and its cost when the agent reports one.

## Requirements

- An Apple silicon Mac running macOS 26 or newer, Node 24+, and the [Apple Container runtime](https://github.com/apple/container) installed and started.
- Python 3.12+ for Harbor. The setup script installs its pinned dependencies into a dedicated virtual environment.
- A login for each provider you use. Crucible matches the [Claude and Codex versions on your PATH](docs/runtime.md#cli-versions). [CREDENTIALS.md](CREDENTIALS.md) covers authentication.

If `container system start` asks for a kernel, run `container system kernel set --recommended` and start it again.

Tasks run on Linux. macOS applications, host executables, and host `node_modules` cannot be used inside a guest; install Linux dependencies with `producer.setup` or the runtime image.

## Install

Ask your agent to follow these steps and link the skill below, or run them yourself. Crucible is installed from source:

```sh
git clone https://github.com/chaseleantj/crucible.git
cd crucible
npm ci
brew install container   # if Apple Container is not installed yet
container system start
npm run setup:runtime    # install pinned Harbor and build the Linux agent image
npm run setup:browsers   # host Chromium for unjudged captures
npm run build
npm link                 # puts `crucible` on your PATH
crucible doctor          # check runtime prerequisites and provider logins
```

## Connect your agent

The [Crucible skill](skills/crucible/SKILL.md) teaches your agent how to configure, run, monitor, and report on experiments. From the Crucible checkout, create the skills folder and link the skill for the agent you use to manage tests:

```sh
# Claude Code
mkdir -p ~/.claude/skills
ln -s "$PWD/skills/crucible" ~/.claude/skills/crucible

# Codex
mkdir -p ~/.codex/skills
ln -s "$PWD/skills/crucible" ~/.codex/skills/crucible

# Cursor Agent
mkdir -p ~/.cursor/skills
ln -s "$PWD/skills/crucible" ~/.cursor/skills/crucible
```

Install the skill for whichever agent manages the experiment; it can test any mix of the three supported agents.

Arms get a copy of your skills folder by default, so keep this skill away from them: add `crucible` to `skills.exclude` in your config (below). Otherwise an agent under test could read about the experiment it is in.

## Configuration

Crucible works without a config file. By default, arms start with the skills in `~/.claude/skills` and finished results are saved to `~/.crucible/archive`. To change that, or to withhold skills from every arm, create `~/.config/crucible/config.yaml`:

```yaml
skills:
  root: ~/.claude/skills          # the skills every arm starts with, unless it runs clean
  exclude: [crucible]             # skills no arm receives
archiveRoot: ~/.crucible/archive  # where finished results are saved
```

`crucible config` prints every setting and where it came from.

## Use the CLI directly

The same workflow is available manually:

```sh
crucible run examples/first-test/experiment.yaml --detach
crucible status -w              # follow every run at work: time, memory, what each arm is doing
crucible status 1c62 --wait     # for an agent: block until the run ends, then print where it stands
crucible result                 # the newest result: outcome, scores, time, cost and memory
crucible compare 1c62 --blind   # judge the outputs side by side yourself
crucible logs 1c62 <arm>        # what one arm's agent did, step by step
crucible                        # runs at work, runs not archived, and the newest results
```

To see every setting before anything starts, run `crucible prepare` and then `crucible plan <run>`, which marks each value you did not set.

A run is named by its ID, any unique start of it, such as `1c62`, or words from its name. `crucible help` lists every command and `crucible help <command>` explains one.

The example compares Claude Code at low and high effort. Change `producer.agent` or `judge.agent` to use Codex or Cursor; each selected provider needs a login. `run` prints the run ID early, then saves the report and archives the outputs when it finishes. It then removes the run records of runs more than 7 days old that are archived or never finished.

The agents reach their providers through the `crucible run` process, so closing its terminal stops them. Add `--detach` to run in the background instead: Crucible prints the run ID and a log path, and the run keeps going after the terminal or agent session closes.

For a custom test, run `crucible init my-test.yaml`, edit the experiment, and write its Markdown rubric. See the [experiment reference](docs/experiments.md) for prompts, inputs, skills, environment variants, and resource settings. Set `judge: none` to compare outputs without scores; Crucible automatically captures static HTML, SVG, and Markdown. Apps that need a build or server need additional setup. Use a shared `series` name for repeated runs and `crucible series <name>` to tally them.

## Runtime and isolation

| Setting | Default |
| --- | --- |
| Arms per experiment | 1–10 |
| Active VMs | As many as fit in half of the Mac's memory, shared across Crucible processes: 4 on a 24 GB Mac, 8 on 48 GB |
| Resources per VM | 2 CPUs, 3 GiB RAM |
| Agent timeout | 6 hours per producer and judge, as a safety net |

VMs have no graphics card: 3D pages and renders run on the CPU, so [very heavy GPU work is a poor fit](docs/runtime.md#no-graphics-card).

A ten-arm test queues the remaining arms without starting extra VMs. For tiny writing or SVG tasks, you can set smaller VMs in the experiment YAML, and more of them run at once:

```yaml
runtime:
  cpus: 1
  memoryMb: 2048
```

Each producer and judge runs in a disposable Linux VM. No host home, project checkout, or other arm is mounted. Native automatic permission review is enabled for all three agents; Codex also uses its Linux workspace sandbox. Provider credentials stay in a host broker. Guests retain public network access and can spend model budget, so only give them data you are willing to send to those services.

See [runtime and isolation](docs/runtime.md) for concurrency rules, permission modes, credential boundaries, and migration from older experiments.

## More documentation

- [docs/experiments.md](docs/experiments.md): every field in the experiment file.
- [docs/runtime.md](docs/runtime.md): VM resources, isolation, and permission review.
- [docs/commands.md](docs/commands.md): every command, the files a run writes, and the archive format.
- [CONTRIBUTING.md](CONTRIBUTING.md): building and testing Crucible itself.
- [CHANGELOG.md](CHANGELOG.md)

## License

MIT. See [LICENSE](LICENSE).
