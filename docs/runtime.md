# Runtime and isolation

| Setting | Default or limit | Scope |
| --- | --- | --- |
| Arms per experiment | 1–10 | Includes the reference arm |
| Active VMs (`runtime.concurrency`) | 2 | Across every Crucible process of the same macOS user |
| Guest memory on this Mac (`guestMemoryMb` in the config file) | All but a quarter of the Mac's memory, and at least 8 GiB left over | Across every Crucible process of the same macOS user |
| CPUs (`runtime.cpus`) | 2 | Per active VM |
| Memory (`runtime.memoryMb`) | 4096 MiB (4 GiB) | Per active VM |
| Producer timeout | 120 minutes | Per producer |
| Judge timeout | 30 minutes | Per judge |

A ten-arm experiment still runs at most two arms at once with these defaults. The remaining arms queue without starting VMs.

Every guest, from every run on the Mac, joins one queue, first come first served. A guest starts when fewer guests are running than its run's `runtime.concurrency` allows and their memory plus its own fits the guest memory budget. So two runs started together share the Mac rather than each taking its full allowance, and a run with different settings waits instead of failing. On a 24 GiB Mac the budget is 16 GiB: two 6 GiB guests run, and a third waits. A guest larger than the whole budget still runs, alone. `crucible status` shows the queue while a run is at work: which guests hold memory, how much of the budget is in use, and each waiting guest's place in line. The queue lives in `~/.local/state/crucible/guests`. It replaces the slot pool in `~/.local/state/crucible/harbor`: a guest an older Crucible still runs counts against the queue, and a dead owner's VM there is removed. An older Crucible does not see this queue, so finish its runs before starting new ones, then delete that folder. Each producer gets a fresh VM; subagents share their parent's VM. The judge gets a separate VM and uses the same queue and resource settings. Guests are deleted after output collection. Queue, boot, and setup time are excluded from reported agent time.

Set resources in the **experiment YAML**, independently of the number of arms:

```yaml
runtime:
  concurrency: 2
  cpus: 2
  memoryMb: 4096
```

Omitted fields keep their defaults. These values must be positive integers; concurrency has no fixed software maximum. Two default VMs have 8 GiB of configured guest memory in total, plus host overhead. To change how much memory guests may take on this Mac, set `guestMemoryMb` in the config file; `crucible config` shows the value in force.

For small tasks, `cpus: 1` and `memoryMb: 2048` may suffice. Increasing concurrency to 10 asks for 40 GiB of guest memory at the default size, or 20 GiB at 2048 MiB; the guest memory budget holds the rest back until memory frees. Measure the actual workload before increasing concurrency. Crucible does not automatically choose resources based on the task.

For browser-heavy 3D tasks, start with `memoryMb: 8192` per VM. Multiple Chromium captures using software rendering can exhaust a 4 GiB guest. Producer and judge instructions ask agents to capture sequentially and close each browser before opening the next; the memory limit below is enforced even if an agent ignores that guidance.

### Memory exhaustion and recovery

Each setup or agent command and all its descendants share a root-owned Linux memory cgroup. Crucible reserves the smaller of 512 MiB or 25% of guest RAM outside that workload limit for supervision and recovery. Workloads cannot increase their own limit or move themselves outside it. Provisioning fails if memory enforcement is unavailable.

If the workload exceeds its limit, Linux kills the workload group while the supervisor remains able to retrieve files. Crucible reads kernel OOM counters and peak usage, reports an explicit out-of-memory failure, and saves `memory.json` in the producer's or judge's agent log directory. Setup commands save numbered `setup-memory-*.json` records. An OOM is never treated as a timeout or a successful result, even when the agent wrote output or emitted a completion event.

Collection first copies the workspace inside the guest, leaving out anything the host cannot unpack safely: Python virtualenvs (any folder holding a `pyvenv.cfg`), links that are absolute or point outside the project, and special files such as pipes and sockets. The agent's own workspace is not changed. Each producer's `collection.json` lists what was left out, and the report repeats it as a warning. A virtualenv is never a deliverable, so leaving it out loses no work.

Failed execution triggers partial-output collection before VM cleanup. A `recovery-*` directory beside the agent logs retains the output and `failure.json`. When the producer is relaunched, by hand or automatically, it moves with the rest of that attempt's logs to `attempts/<producer>-<n>/` in the run. If collection fails, the diagnosis remains with `collected: false`. These snapshots are unfinished work and are not scored. Host runtime configuration and frozen judge inputs are excluded from judge recovery snapshots.

Log-read transport timeouts have bounded retries; they are separate from the producer's time budget and from confirmed OOM. If a VM is still present, `container logs --boot <name>` exposes its kernel log. Memory increases are never automatic: adjust the experiment's resources and prepare a new run so its recorded configuration describes the comparison accurately.

### Infrastructure failures

A producer the environment failed, rather than its own work, is relaunched once, automatically. The runner waits at least 60 seconds, then until the Mac can reach the network again, for up to 15 minutes more; `crucible status` shows the producer as relaunching. The relaunch is the same one `crucible start` does: a fresh workspace from the frozen copies and a fresh guest. Stopping the run during the wait cancels the relaunch. These count as the environment's failures:

- the guest would not boot, could not run a command, or its worker died
- a setup command failed on a network error: DNS, a refused, reset or timed-out connection, a server's 5xx, or a download cut short so its hash no longer matches
- the agent stopped on a 5xx or an overload from the model API or the inference gateway, or on a request to it that broke in transit (a connection error, or a response cut short)

A producer that ran out of memory, timed out, or failed on its own work is not relaunched, nor is a setup command that failed for any other reason. A failed second attempt fails the producer as before. The first attempt's logs move to `attempts/<producer>-1/` in the run, so the report's time and tokens count only the attempt that finished, and the report's integrity section names every relaunch and its cause.

The runner keeps the Mac from idle sleep for as long as it runs, through the queue, every producer, the wait before a relaunch, and the judge. A Mac that sleeps, as one on battery will once nothing holds it awake, runs its guests only in seconds-long dark wakes: they lose DNS, miss their deadlines to start commands, and fail to stop. For long runs, keep the Mac on power as well.

A guest that will not stop, such as one whose `container stop` fails with "exec … does not exist", is killed and deleted instead. If even that fails, the run carries on: the producer's result stands, the leftover is noted in the run's events, and the guest queue removes the VM before it admits the next guest, counting its memory until then.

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

The judge receives anonymous outputs in shuffled order. Preparation checks for explicit candidate names and copied withheld inputs; output style can still reveal a treatment. Reports and the dashboard reveal the arm labels after judging.

`sandbox: false` is no longer supported. Remove it when migrating an older experiment. Host `nodeModules` sharing is also rejected; use a Linux setup command such as `producer: {agent: claude, setup: npm ci}` with a frozen package manifest and lockfile. Old reports and archives remain readable.
