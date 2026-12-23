import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

import leftovers
import worker

RESULT = {"type": "result", "subtype": "success", "is_error": False}
LISTENING, ESTABLISHED = "0A", "01"


def tasks(*kinds):
    return {"type": "system", "subtype": "background_tasks_changed",
            "tasks": [{"task_id": f"task{index}", "task_type": kind} for index, kind in enumerate(kinds)]}


def lines(*events):
    return "".join(json.dumps(event) + "\n" for event in events)


class Guest:
    """A /proc with Claude Code as process 10 and whatever a test adds under it."""

    def __init__(self, root):
        self.proc = root / "proc"
        (self.proc / "net").mkdir(parents=True)
        self.sockets = {}
        self.process(10, parent=1, sockets={900: ESTABLISHED})

    def process(self, pid, parent, task=None, sockets={}, cpu=0):
        files = self.proc / str(pid) / "fd"
        files.mkdir(parents=True, exist_ok=True)
        ticks = cpu * os.sysconf("SC_CLK_TCK")
        (files.parent / "stat").write_text(f"{pid} (a (b) c) S {parent} 0 0 0 0 0 0 0 0 0 {round(ticks)} 0 0 0")
        links = [f"/tmp/tasks/{task}.output"] if task else []
        for link in [*links, *(f"socket:[{inode}]" for inode in sockets)]:
            path = files / str(len(list(files.iterdir())))
            path.symlink_to(link)
        self.sockets.update(sockets)
        rows = ["header", *(f"0: 0100007F:1F90 00000000:0000 {state} 0:0 0:0 0 1000 0 {inode}" for inode, state in self.sockets.items())]
        (self.proc / "net" / "tcp").write_text("\n".join(rows))

    def server(self, task="task0", pid=20):
        """The shell Claude Code starts for a background command, and the server it waits for."""
        self.process(pid, parent=10, task=task)
        self.process(pid + 1, parent=pid, task=task, sockets={pid + 1: LISTENING})


class GuestTestCase(unittest.TestCase):
    def setUp(self):
        # Only the guest's supervisor is root.
        for name in ("seteuid", "setegid"):
            identity = patch.object(leftovers.os, name)
            identity.start()
            self.addCleanup(identity.stop)


class LeftoverServersTests(GuestTestCase):
    def setUp(self):
        super().setUp()
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.guest = Guest(self.root)
        self.stdout = self.root / "stdout"
        self.stdout.touch()
        self.watch = leftovers.LeftoverServers(self.stdout, self.guest.proc)
        self.addCleanup(self.watch.stream.close)
        self.now = 0

    def write(self, *events):
        with self.stdout.open("a") as output:
            output.write(lines(*events))

    def ends_within(self, seconds, each=lambda: None):
        for _ in range(seconds):
            self.now += 1
            each()
            if self.watch.only_servers_left(self.now):
                return True
        return False

    def test_servers_left_after_the_answer_end_it_after_the_grace_period(self):
        self.guest.server("task0", 20)
        self.guest.server("task1", 30)
        self.write(tasks("local_bash", "local_bash"), RESULT)
        self.assertFalse(self.ends_within(leftovers.GRACE_SECONDS))
        self.assertTrue(self.ends_within(3))
        self.assertEqual(self.watch.answered_at, 1)

    def test_a_server_with_helper_processes_is_still_a_server(self):
        self.guest.server()
        self.guest.process(22, parent=21)
        self.write(tasks("local_bash"), RESULT)
        self.assertTrue(self.ends_within(100))

    def test_a_server_running_before_the_answer_ends_nothing(self):
        self.guest.server()
        self.write(tasks("local_bash"), {"type": "assistant"})
        self.assertFalse(self.ends_within(500))

    def test_a_later_turn_is_not_cut_off(self):
        self.guest.server()
        self.write(tasks("local_bash"), RESULT)
        self.assertFalse(self.ends_within(leftovers.GRACE_SECONDS - 5))
        self.write({"type": "system", "subtype": "init"}, {"type": "assistant"})
        self.assertFalse(self.ends_within(500))
        self.write(RESULT)
        self.assertFalse(self.ends_within(leftovers.GRACE_SECONDS))
        self.assertTrue(self.ends_within(3))

    def test_background_work_that_will_wake_the_agent_is_waited_for(self):
        # One command each: a build, a script beside its own server, a subagent.
        self.guest.process(30, parent=10, task="task1")
        self.guest.process(31, parent=30, task="task1")
        self.write(tasks("local_bash", "local_bash"), RESULT)
        self.guest.server()
        self.assertFalse(self.ends_within(500))
        self.guest.process(31, parent=30, sockets={31: LISTENING})
        self.guest.process(32, parent=30, task="task1")
        self.assertFalse(self.ends_within(500))
        self.write(tasks("local_bash", "local_agent"), RESULT)
        self.assertFalse(self.ends_within(500))

    def test_a_listening_process_at_work_is_waited_for(self):
        self.guest.server()
        self.write(tasks("local_bash"), RESULT)

        def work():
            self.guest.process(20, parent=10, cpu=self.now / 2)

        self.assertFalse(self.ends_within(500, each=work))
        self.assertTrue(self.ends_within(100))

    def test_a_server_someone_is_connected_to_is_waited_for(self):
        self.guest.server()
        self.guest.process(21, parent=20, sockets={40: ESTABLISHED})
        self.write(tasks("local_bash"), RESULT)
        self.assertFalse(self.ends_within(500))

    def test_a_failed_result_and_unfamiliar_output_end_nothing(self):
        self.guest.server()
        self.write(tasks("local_bash"), {**RESULT, "is_error": True})
        self.assertFalse(self.ends_within(500))
        self.write(RESULT, ["not an event"], {"subtype": "background_tasks_changed", "tasks": [{}]})
        self.assertFalse(self.ends_within(500))


class SupervisorTests(GuestTestCase):
    def run_supervisor(self, wait, stdout, end_with_servers=True):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            Guest(root).server()
            for name, value in {"stdin": "", "memory.events": "oom_kill 0\n", "memory.max": "768", "memory.peak": "700"}.items():
                (root / name).write_text(value)
            process = Mock()
            process.wait.side_effect = wait

            def start(*args, **kwargs):
                kwargs["stdout"].write(stdout.encode())
                kwargs["stdout"].flush()
                return process

            script = worker.execution_script(str(root), str(root), "claude", 5, {}, end_with_servers)
            script = script.replace("GRACE_SECONDS = 60", "GRACE_SECONDS = 0.01").replace('Path("/proc")', f"Path({str(root / 'proc')!r})")
            with patch.object(subprocess, "Popen", side_effect=start), patch.object(worker.os, "killpg") as terminate:
                exec(script, {})
            return json.loads((root / "result").read_text()), terminate, (root / "stderr").read_text()

    def test_leftover_server_counts_as_a_normal_exit_and_reports_the_idle_time(self):
        def wait(timeout=None):
            if timeout is None:
                return -15
            leftovers.time.sleep(0.02)
            raise subprocess.TimeoutExpired("agent", timeout)

        result, terminate, stderr = self.run_supervisor(wait, lines(tasks("local_bash"), RESULT))
        self.assertEqual((result["code"], result["timedOut"]), (0, False))
        self.assertGreater(result["idleMs"], 0)
        terminate.assert_called_once()
        self.assertIn("only servers", stderr)

    def test_an_agent_that_exits_by_itself_is_unchanged(self):
        for code in (0, 1):
            for watched in (True, False):
                result, terminate, stderr = self.run_supervisor(lambda timeout=None: code, lines(RESULT), watched)
                self.assertEqual((result["code"], result["timedOut"], stderr), (code, False, ""))
                self.assertNotIn("idleMs", result)
                terminate.assert_not_called()


if __name__ == "__main__":
    unittest.main()
