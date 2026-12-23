"""
Tells when Claude Code has given its final answer and only servers it started keep it running.

`claude -p` stays open after its last turn while a background command runs, and takes
another turn when that command ends. Its events describe a build and a forgotten dev
server alike, so the processes decide: a server listens and does nothing. Anything
that does not clearly match is waited for. The supervisor in worker.py runs this
file's source inside the guest.
"""
import json
import os
import subprocess
import time
from pathlib import Path

# Costs a run at most this once, while a browser that just closed lets go of its server.
GRACE_SECONDS = 60
POLL_SECONDS = 1
IDLE_CPU_SHARE = 0.1
LISTENING, ESTABLISHED = "0A", "01"
AGENT_ID = 1000


class LeftoverServers:
    def __init__(self, stdout, proc=Path("/proc")):
        self.stream = stdout.open("rb")
        self.proc = proc
        self.partial = b""
        self.tasks = []
        self.answered_at = None
        self.idle_since = None
        self.last_poll = None

    def wait(self, child, timeout):
        """True once only servers are left, False when the child exits by itself; raises at the timeout."""
        deadline = time.monotonic() + timeout
        while not self.only_servers_left(time.monotonic()):
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise subprocess.TimeoutExpired("agent", timeout)
            try:
                child.wait(timeout=min(POLL_SECONDS, remaining))
                return False
            except subprocess.TimeoutExpired:
                pass
        return True

    def only_servers_left(self, now):
        self.read_events(now)
        cpu = self.servers_cpu() if self.answered_at is not None else None
        previous, self.last_poll = self.last_poll, (now, cpu)
        if cpu is None or previous is None or previous[1] is None:
            self.idle_since = None
            return False
        if cpu - previous[1] > IDLE_CPU_SHARE * (now - previous[0]):
            self.idle_since = None
        elif self.idle_since is None:
            self.idle_since = previous[0]
        return self.idle_since is not None and now - self.idle_since >= GRACE_SECONDS

    def read_events(self, now):
        """The answer is final only while its result is the last event: another turn starts with new ones."""
        *lines, self.partial = (self.partial + self.stream.read()).split(b"\n")
        for line in lines:
            try:
                event = json.loads(line)
            except ValueError:
                event = None
            # An unfamiliar event must never end the supervisor, and the agent with it.
            event = event if isinstance(event, dict) else {}
            if event.get("subtype") == "background_tasks_changed":
                self.tasks = event.get("tasks", [])
            self.answered_at = now if event.get("type") == "result" and event.get("is_error") is False else None
            self.idle_since = None

    def servers_cpu(self):
        """CPU seconds the background commands have used, or None unless every one of them is just a server."""
        if not self.tasks or any(task.get("task_type") != "local_bash" for task in self.tasks):
            return None
        # The guest's root may not look into another user's process; the agent's own user may.
        os.setegid(AGENT_ID)
        os.seteuid(AGENT_ID)
        try:
            parents, cpu, files = self.processes()
        finally:
            os.seteuid(0)
            os.setegid(0)
        sockets = self.sockets()

        def ancestors(pid):
            while pid := parents.get(pid):
                yield pid

        total = 0
        for task in self.tasks:
            # Claude Code sends a command's output to a file named after its task.
            output = f"/{task.get('task_id')}.output"
            holders = {pid for pid, links in files.items() if any(link.endswith(output) for link in links)}
            members = {pid for pid in parents if pid in holders or not holders.isdisjoint(ancestors(pid))}
            states = {pid: {sockets.get(link) for link in files.get(pid, ())} for pid in members}
            listeners = {pid for pid in members if LISTENING in states[pid]}
            # The shell that waits for a server and the helpers a server starts belong to it.
            # A sibling, such as a script that runs beside it, is work of its own.
            belonging = listeners.union(*map(ancestors, listeners), (pid for pid in members if not listeners.isdisjoint(ancestors(pid))))
            if not listeners or not members <= belonging or any(ESTABLISHED in state for state in states.values()):
                return None
            total += sum(cpu[pid] for pid in members)
        return total

    def processes(self):
        parents, cpu, files = {}, {}, {}
        for entry in self.proc.iterdir():
            if not entry.name.isdigit():
                continue
            pid = int(entry.name)
            try:
                fields = (entry / "stat").read_text().rpartition(")")[2].split()
                parents[pid], cpu[pid] = int(fields[1]), (int(fields[11]) + int(fields[12])) / os.sysconf("SC_CLK_TCK")
                files[pid] = {os.readlink(link) for link in (entry / "fd").iterdir()}
            except OSError:
                pass  # It ended during the scan, or its files are closed to us.
        return parents, cpu, files

    def sockets(self):
        """Each TCP socket's state, by the name a process's open file has for it."""
        states = {}
        for table in ("tcp", "tcp6"):
            try:
                rows = (self.proc / "net" / table).read_text().splitlines()[1:]
            except FileNotFoundError:
                continue  # A guest without IPv6.
            states.update((f"socket:[{row[9]}]", row[3]) for row in map(str.split, rows))
        return states
