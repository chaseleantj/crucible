import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { processExists } from "./agent.js";
import { RUNNER_ROOT } from "./paths.js";
import type { MemorySample, StartCheck } from "./types.js";

const RUNTIME = join(RUNNER_ROOT, "runtime");
const PYTHON = join(homedir(), ".local", "share", "crucible", "harbor", "venv", "bin", "python");
/** The worker's own cleanup, a stop and then a forced kill and delete, finishes well inside this. */
const CLOSE_TIMEOUT_MS = 120_000;
/** The guest slot pool every Crucible process of this user shares; worker.py's Slot owns it and its layout. */
const GUEST_SLOTS = join(homedir(), ".local", "state", "crucible", "harbor");

export interface HarborOptions {
  workspace: string;
  cpus: number;
  memoryMb: number;
  maxConcurrent: number;
  /** Who the guest is for, as the queue shows it: run id and agent id. */
  label: string;
  /** A free slot goes to the highest of these waiting, across every run on this Mac. */
  priority: number;
  signal?: AbortSignal;
  onStarted?: (process: { pid: number }) => void | Promise<void>;
}

export interface HarborCommand {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  stdin?: string;
  timeoutMs?: number;
  /** End Claude Code once it has answered and only servers it started keep it open; runtime/leftovers.py decides. */
  endWithServers?: boolean;
  signal?: AbortSignal;
  onStdout?: (chunk: string) => void | Promise<void>;
  onStderr?: (chunk: string) => void | Promise<void>;
  /** The workload's memory, every few seconds while the command runs. */
  onMemory?: (memory: MemorySample) => void | Promise<void>;
}

export interface HarborResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** How long the command sat idle after its final answer, when `endWithServers` ended it. */
  idleMs?: number;
  memory?: GuestMemory;
}

export interface GuestMemory {
  limitBytes: number;
  peakBytes: number;
  oomKilled: boolean;
}

export function memoryFailure(memory: GuestMemory | undefined): string | null {
  if (!memory?.oomKilled) return null;
  const mib = (bytes: number) => Math.ceil(bytes / 1024 / 1024);
  return `Guest ran out of memory (workload limit ${mib(memory.limitBytes)} MiB, peak ${mib(memory.peakBytes)} MiB). Reduce concurrent browser captures or increase runtime.memoryMb.`;
}

interface Pending {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  onStdout?: HarborCommand["onStdout"];
  onStderr?: HarborCommand["onStderr"];
  onMemory?: HarborCommand["onMemory"];
  callbacks: Promise<void>;
  callbackError?: Error;
}

export class HarborSession {
  readonly pid: number;
  readonly workspace = "/workspace";
  hostAddress = "";
  name = "";
  metadata: Record<string, unknown> = {};
  private sequence = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly exited: Promise<void>;
  private closed = false;
  private closing?: Promise<string | null>;
  private diagnostic = "";
  private exitFailure?: Error;

  constructor(private readonly process: ChildProcessWithoutNullStreams) {
    if (!process.pid) {
      process.once("error", () => {});
      throw new Error("Could not start Harbor runtime worker");
    }
    this.pid = process.pid;
    createInterface({ input: process.stdout }).on("line", (line) => this.receive(line));
    process.stderr.on("data", (chunk: Buffer) => {
      this.diagnostic = (this.diagnostic + chunk.toString()).slice(-4000);
    });
    process.stdin.on("error", (error: Error) => this.fail(error));
    this.exited = new Promise((resolve) => {
      process.once("error", (error) => { this.fail(error); resolve(); });
      process.once("close", (code) => {
        this.closed = true;
        const error = new Error(`Harbor worker exited (${code ?? "signal"})${this.diagnostic ? `: ${this.diagnostic}` : ""}`);
        if (code !== 0) this.exitFailure = error;
        this.fail(error);
        resolve();
      });
    });
  }

  private fail(error: Error): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  private receive(line: string): void {
    let message: { id: number; result?: unknown; error?: string; event?: string; data?: string; memory?: MemorySample };
    try { message = JSON.parse(line) as typeof message; }
    catch { this.fail(new Error("Harbor worker returned an invalid protocol message")); this.process.kill("SIGTERM"); return; }
    const pending = this.pending.get(message.id);
    if (!pending) return;
    if (message.event) {
      const { data, memory } = message;
      const output = message.event === "stdout" ? pending.onStdout : pending.onStderr;
      const callback = memory ? pending.onMemory && (() => pending.onMemory!(memory)) : output && data ? () => output(data) : undefined;
      if (callback) pending.callbacks = pending.callbacks.then(callback).catch((error: unknown) => {
        pending.callbackError = error instanceof Error ? error : new Error(String(error));
      });
      return;
    }
    this.pending.delete(message.id);
    void pending.callbacks.then(() => {
      if (pending.callbackError) pending.reject(pending.callbackError);
      else if (message.error) pending.reject(new Error(message.error));
      else pending.resolve(message.result);
    }, (error: unknown) => pending.reject(error instanceof Error ? error : new Error(String(error))));
  }

  async request<T>(op: string, values: Record<string, unknown>, callbacks: Pick<HarborCommand, "onStdout" | "onStderr" | "onMemory"> = {}): Promise<T> {
    if (this.closed || this.closing) throw new Error("Harbor session is closed");
    const id = ++this.sequence;
    const result = new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, callbacks: Promise.resolve(), ...callbacks });
    });
    this.process.stdin.write(JSON.stringify({ id, op, ...values }) + "\n", (error) => {
      if (error) { this.pending.get(id)?.reject(error); this.pending.delete(id); }
    });
    return await result as T;
  }

  async execute(options: HarborCommand): Promise<HarborResult> {
    const { onStdout, onStderr, onMemory, signal, ...command } = options;
    const cancel = () => { this.process.kill("SIGTERM"); };
    signal?.throwIfAborted();
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      return await this.request<HarborResult>("execute", command, {
        ...(onStdout ? { onStdout } : {}), ...(onStderr ? { onStderr } : {}), ...(onMemory ? { onMemory } : {}),
      });
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }

  async upload(localPath: string, guestPath: string): Promise<void> {
    await this.request("upload", { source: localPath, destination: guestPath });
  }

  async forwardPort(hostPort: number): Promise<number> {
    return (await this.request<{ port: number }>("forward", { port: hostPort })).port;
  }

  /**
   * Copies the guest's files back; returns what was left out because the host cannot unpack it safely.
   * If unpacking still fails, the guest's files stay in the tar file `keep`.
   */
  async collect(relativePath: string, keep: string): Promise<string[]> {
    return (await this.request<{ omitted?: string[] }>("collect", { relative: relativePath, keep })).omitted ?? [];
  }

  /**
   * Ends the session and removes its guest. A guest that would not go away is a
   * warning, never a failure: the agent's work is already decided, and the queue
   * removes a left-over VM before it admits the next guest.
   */
  close(): Promise<string | null> {
    if (this.closing) return this.closing;
    this.closing = (async () => {
      if (!this.closed) this.process.stdin.end();
      const timeout = setTimeout(() => this.process.kill("SIGKILL"), CLOSE_TIMEOUT_MS);
      try { await this.exited; }
      finally { clearTimeout(timeout); }
      return this.exitFailure ? `Guest cleanup did not finish; the next guest admission removes the VM. ${this.exitFailure.message}` : null;
    })();
    return this.closing;
  }
}

// All guests launched by this invocation use the same image, including queued arms.
let imagePromise: Promise<string> | undefined;
function guestImage(): Promise<string> {
  return imagePromise ??= promisify(execFile)(PYTHON, [join(RUNTIME, "image.py")], {
    timeout: 600_000, maxBuffer: 16 * 1024 * 1024,
  }).then(({ stdout }) => stdout.trim());
}

export async function harborChecks(): Promise<StartCheck[]> {
  const checks: StartCheck[] = [];
  const check = async (name: string, command: string, args: string[]) => {
    try {
      await promisify(execFile)(command, args, { timeout: 15_000 });
      checks.push({ name, passed: true });
    } catch {
      checks.push({ name, passed: false, detail: "Run npm run setup:runtime after installing Apple container and starting its service." });
    }
  };
  const commit = readFileSync(join(RUNTIME, "requirements.txt"), "utf8").match(/@([a-f0-9]{40})$/m)?.[1];
  if (!commit) throw new Error("Harbor dependency pin is missing");
  await check("Harbor Python runtime", PYTHON, ["-c", "import importlib.metadata,json,sys; from harbor.environments.apple_container import AppleContainerEnvironment; assert json.loads(importlib.metadata.distribution('harbor').read_text('direct_url.json'))['vcs_info']['commit_id'] == sys.argv[1]", commit]);
  await check("Apple container service", "container", ["list", "--format", "json"]);
  if (checks.every(check => check.passed)) {
    const name = "Crucible guest image";
    try {
      checks.push({ name, passed: true, detail: await guestImage() });
    } catch (error) {
      checks.push({ name, passed: false, detail: String(error).slice(-2000) });
    }
  }
  return checks;
}

export async function openHarbor(options: HarborOptions): Promise<HarborSession> {
  if (!existsSync(PYTHON)) throw new Error("Harbor runtime is not installed. Run bash runtime/setup.sh first.");
  options.signal?.throwIfAborted();
  const image = await guestImage();
  options.signal?.throwIfAborted();
  // Provider credentials never enter this host worker's environment or the guest image.
  const environment: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: homedir(), PYTHONUNBUFFERED: "1" };
  const processHandle = spawn(PYTHON, ["-B", join(RUNTIME, "worker.py")], { env: environment, stdio: "pipe", detached: true });
  const session = new HarborSession(processHandle);
  const cancel = () => { processHandle.kill("SIGTERM"); };
  options.signal?.addEventListener("abort", cancel, { once: true });
  try {
    await options.onStarted?.({ pid: session.pid });
    options.signal?.throwIfAborted();
    const { signal: _signal, onStarted: _onStarted, ...request } = options;
    const ready = await session.request<{ workspace: string; hostAddress: string; name: string; metadata?: Record<string, unknown> }>("start", { ...request, image });
    session.hostAddress = ready.hostAddress;
    session.name = ready.name;
    session.metadata = ready.metadata ?? {};
    return session;
  } catch (error) {
    await session.close();
    throw error;
  } finally {
    options.signal?.removeEventListener("abort", cancel);
  }
}

export interface GuestSlot {
  name: string;
  /** Who the guest is for: run id and agent id. Empty for a guest an older Crucible started. */
  label: string;
  /** When it took its slot, or began waiting for one; seconds since the epoch. */
  since: number;
  /** Its place in the queue, while it waits. */
  priority?: number;
}

/**
 * The machine-wide slot pool as `crucible status` shows it: the guests holding
 * a slot, oldest first, and those waiting for one, in the order they get it.
 */
export function guestSlots(directory = GUEST_SLOTS): { capacity: number | null; running: GuestSlot[]; waiting: GuestSlot[] } {
  let names: string[];
  try { names = readdirSync(directory); }
  catch { return { capacity: null, running: [], waiting: [] }; }
  const read = (name: string): GuestSlot | null => {
    try {
      const entry = JSON.parse(readFileSync(join(directory, name), "utf8")) as Partial<GuestSlot> & { name: string; pid: number };
      return processExists(entry.pid) ? { name: entry.name, label: entry.label ?? "", since: entry.since ?? 0, ...(entry.priority === undefined ? {} : { priority: entry.priority }) } : null;
    } catch { return null; }
  };
  const live = (pattern: RegExp) => names.filter((name) => pattern.test(name)).map(read)
    .filter((guest): guest is GuestSlot => guest !== null).sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0) || a.since - b.since);
  let capacity: number | null = null;
  try { capacity = JSON.parse(readFileSync(join(directory, "capacity.json"), "utf8")) as number; } catch { /* no guest has started yet */ }
  return { capacity, running: live(/^slot-\d+\.json$/), waiting: live(/^waiting-.+\.json$/) };
}
