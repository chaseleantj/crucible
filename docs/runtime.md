# Runtime and isolation

| Setting | Default or limit | Scope |
| --- | --- | --- |
| Arms per experiment | 1–10 | Includes the reference arm |
| Active VMs (`runtime.concurrency`) | As many as fit in half of the Mac's memory, at least 1 | Shared across Crucible processes under the same macOS user |
| CPUs (`runtime.cpus`) | 2 | Per active VM |
| Memory (`runtime.memoryMb`) | 3072 MiB (3 GiB) | Per active VM |
| Agent timeout | 6 hours | Per producer and per judge; only catches an agent that has gone wrong |

With these defaults, a Mac with 24 GB of memory runs 4 VMs at once and one with 48 GB runs 8. The remaining arms queue without starting VMs. Each producer gets a fresh VM; subagents share their parent's VM. The judge gets a separate VM and uses the same queue and resource settings. A free slot goes to a waiting judge first, then to the waiting arm with the longest [`estimate`](experiments.md#estimates), across every run on the Mac. Guests are deleted after output collection. While a run is at work, `crucible status` lists the guests holding a slot and those waiting for one, in the order they get it; a producer still waiting reads `waiting for a guest slot`. Queue, boot, and setup time are excluded from reported agent time.

Set resources in the **experiment YAML**, independently of the number of arms:

```yaml
runtime:
  concurrency: 4
  cpus: 2
  memoryMb: 3072
```

Omitted fields keep their defaults. The default concurrency is worked out from the experiment's own `memoryMb`, so a run with bigger VMs runs fewer of them. These values must be positive integers; concurrency has no fixed software maximum. Runs with the same concurrency share the slots. A run with a different one waits until every running VM is done. It keeps its place in the queue, and once it is next, no other VM starts before it. So set `concurrency` yourself when runs with different `memoryMb` values should overlap.

For small tasks, `cpus: 1` and `memoryMb: 2048` may suffice. If you raise concurrency above the default, allow room for macOS, other apps, and VM overhead, and measure the actual workload first. Crucible does not automatically choose resources based on the task.

### No graphics card

Guests have no access to the Mac's GPU. WebGL in Chromium uses software rendering, and tools such as Blender run on the CPU, for producers and the judge alike. Every arm has the same limit, but heavy GPU work, such as path tracing, light baking or large real-time scenes, can take hours, and pages run far slower than on a normal machine. Crucible is a poor fit for it.

For browser-heavy 3D tasks, start with `memoryMb: 8192` per VM. Multiple Chromium captures using software rendering can exhaust a guest of the default size. Producer and judge instructions ask agents to capture sequentially and close each browser before opening the next; the memory limit below is enforced even if an agent ignores that guidance.

### Memory exhaustion and recovery

Each setup or agent command and all its descendants share a root-owned Linux memory cgroup. Crucible reserves the smaller of 512 MiB or 25% of guest RAM outside that workload limit for supervision and recovery. Workloads cannot increase their own limit or move themselves outside it. Provisioning fails if memory enforcement is unavailable.

If the workload exceeds its limit, Linux kills the workload group while the supervisor remains able to retrieve files. Crucible reads kernel OOM counters and peak usage, reports an explicit out-of-memory failure, and saves `memory.json` in the producer's or judge's agent log directory. Setup commands save numbered `setup-memory-*.json` records. An OOM is never treated as a timeout or a successful result, even when the agent wrote output or emitted a completion event.

Collection first copies the workspace inside the guest, leaving out anything the host cannot unpack safely: Python virtualenvs (any folder holding a `pyvenv.cfg`), links that are absolute or point outside the project, special files such as pipes and sockets, and all but one of any names in a folder that a Mac's disk takes for the same one, such as `Notes.md` and `notes.md`. The agent's own workspace is not changed. Each producer's `collection.json` lists what was left out, and the report repeats it as a warning. A virtualenv is never a deliverable, so leaving it out loses no work.

Failed execution triggers partial-output collection before VM cleanup. A `recovery-*` directory beside the agent logs retains the output and `failure.json`. When the producer is relaunched, by hand or automatically, it moves with the rest of that attempt's logs to `attempts/<producer>-<n>/` in the run. If collection fails, the diagnosis remains with `collected: false`; files that left the guest but could not be unpacked stay beside it in `uncollected.tar`. These snapshots are unfinished work and are not scored. Host runtime configuration and frozen judge inputs are excluded from judge recovery snapshots.

Log-read transport timeouts have bounded retries; they are separate from the producer's time budget and from confirmed OOM. If a VM is still present, `container logs --boot <name>` exposes its kernel log. Memory increases are never automatic: adjust the experiment's resources and prepare a new run so its recorded configuration describes the comparison accurately.

### Servers left running

Claude Code stays open after its final answer while a command it started in the background still runs, and takes another turn when that command ends. A forgotten dev server would hold it open for up to two hours, Claude Code's own limit. So Crucible ends Claude Code once its last event has been a successful result, and every background command left has been an idle server, for 60 seconds. An idle server listens on a TCP port, has no open connections and uses almost no CPU. The agent counts as complete, its outputs are collected as usual, its reported time stops at the answer, and `stderr.log` in its log directory says what happened.

Everything else is waited for: a background subagent, a build, a file watcher that listens on no port, or a script running beside its own server. The events do not say whether a command is a server, so one case can be misjudged: a script that opens a port itself and then does nothing for a minute before it goes on. Its files are kept, but the agent does not get the turn that would have followed.

`codex exec` exits when its turn completes, so it does not need this. Cursor is not covered: a server it leaves running may hold it open until the timeout. Producers and judges are all told to stop what they started before they answer.

### Infrastructure failures

A producer the environment failed, rather than its own work, is relaunched once, automatically. The runner waits at least 60 seconds, then until the Mac can reach the network again, for up to 15 minutes more; `crucible status` shows the producer as relaunching. The relaunch is the same one `crucible start` does: a fresh workspace from the frozen copies and a fresh guest. Stopping the run during the wait cancels the relaunch. These count as the environment's failures:

- the guest would not boot, could not run a command, or its worker died
- a setup command failed on a network error: DNS, a refused, reset or timed-out connection, a server's 5xx, or a download cut short so its hash no longer matches
- the agent stopped on a 5xx or an overload from the model API or the inference gateway, or on a request to it that broke in transit (a connection error, or a response cut short)

A producer that ran out of memory, timed out, or failed on its own work is not relaunched, nor is a setup command that failed for any other reason. A failed second attempt fails the producer as before. The first attempt's logs move to `attempts/<producer>-1/` in the run, so the report's time and tokens count only the attempt that finished, and the report's integrity section names every relaunch and its cause.

The runner keeps the Mac from idle sleep for as long as it runs, through the queue, every producer, the wait before a relaunch, and the judge. A Mac that sleeps, as one on battery will once nothing holds it awake, runs its guests only in seconds-long dark wakes: they lose DNS, miss their deadlines to start commands, and fail to stop. For long runs, keep the Mac on power as well.

A guest that will not stop, such as one whose `container stop` fails with "exec … does not exist", is killed and deleted instead. If even that fails, the run carries on: the producer's result stands, the leftover is noted in the run's events, and the slot pool removes the VM before it gives the slot to another guest.

## Isolation and credentials

Harbor creates a disposable Linux guest for each producer and judge. Crucible uploads the selected project and that arm's frozen skills and inputs, then retrieves outputs before deleting the guest. No host home, project checkout, or sibling arm is mounted. The guest is the outer execution boundary. Native automatic permission review is also enabled for producers and judges:

| Agent | Permission mode | Inner sandbox |
| --- | --- | --- |
| Codex | `--approve-for-me` | Native Linux workspace sandbox |
| Claude | `--permission-mode auto --permission-prompts none` | No additional sandbox enabled by Crucible |
| Cursor | `--auto-review` | Disabled; the VM provides isolation |

These modes review eligible actions automatically; they do not send every action to a reviewer. An action needing manual approval can be denied in an unattended run. Crucible never retries a denied action with bypass permissions. Model or account restrictions on automatic review can prevent a run from completing. Review may add latency or usage, and different harnesses apply different policies. Native usage reports may not itemize reviewer costs.

Public network access remains available at the VM boundary; native review and sandbox rules may impose further restrictions. Review reduces risk but does not make assigned data safe from every prompt injection.

The credential broker stays on the host. Agents receive stand-in tokens, and the broker substitutes your existing login only on the provider's API routes. Bedrock, Vertex, and a bare Cursor API key without a login are rejected because those authentication flows are not brokered; see [credential setup](../CREDENTIALS.md). Agents can spend model budget and send their assigned project data over the network.

The judge receives anonymous outputs in shuffled order. Preparation checks for explicit candidate names and copied withheld inputs; output style can still reveal a treatment. Reports reveal the arm labels after judging.

`sandbox: false` is no longer supported. Remove it when migrating an older experiment. Host `nodeModules` sharing is also rejected; use a Linux setup command such as `producer: {agent: claude, setup: npm ci}` with a frozen package manifest and lockfile. Old reports and archives remain readable.

## CLI versions

Setup, doctor and run startup check every absolute directory on PATH for Claude Code and Codex. Crucible selects the newest stable version of each, comparing version numbers numerically. It installs the corresponding Linux npm packages in a guest image cached by version pair. A change triggers a build on first use. All guests launched by the same invocation share that image. A separate restart or judge command checks again. Each agent’s runtime.json records the actual guest versions.

If a CLI is absent, its package uses npm’s latest tag at image build time. An installed CLI with no readable stable version or an unavailable matching package stops startup. Cursor stays pinned. Host binaries and credentials are never copied into the image.
