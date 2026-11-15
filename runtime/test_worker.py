import asyncio
import base64
from contextlib import redirect_stderr, redirect_stdout
import io
import json
import os
import subprocess
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, Mock, patch

import worker


def guest(letter):
    return "crucible-" + letter * 32


class QueueTests(unittest.IsolatedAsyncioTestCase):
    async def test_memory_budget_applies_across_sessions_and_queue_cancellation(self):
        with tempfile.TemporaryDirectory() as root:
            guests = [worker.Admission(root) for _ in range(3)]
            await guests[0].acquire(guest("a"), 6144, 4, 16384, "ab-1/p-a")
            await guests[1].acquire(guest("b"), 6144, 4, 16384, "ab-2/p-b")
            queued = asyncio.create_task(guests[2].acquire(guest("c"), 6144, 4, 16384, "ab-3/p-c"))
            await asyncio.sleep(0.1)
            self.assertFalse(queued.done(), "a third 6 GiB guest does not fit a 16 GiB budget")
            self.assertEqual([entry["label"] for entry in guests[2].waiting()], ["ab-3/p-c"])
            queued.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await queued
            self.assertIsNone(guests[2].handle)
            self.assertEqual(list(Path(root).glob("*.waiting")), [], "a cancelled guest leaves the line")
            for admission in guests:
                admission.release(True)

    async def test_waiting_guest_starts_when_memory_frees(self):
        with tempfile.TemporaryDirectory() as root:
            first, second = worker.Admission(root), worker.Admission(root)
            await first.acquire(guest("a"), 6144, 2, 8192, "first")
            queued = asyncio.create_task(second.acquire(guest("b"), 4096, 2, 8192, "second"))
            await asyncio.sleep(0.1)
            self.assertFalse(queued.done())
            first.release(True)
            await asyncio.wait_for(queued, 3)
            second.release(True)
            self.assertEqual(sorted(path.name for path in Path(root).iterdir()), ["queue.lock"])

    async def test_runs_with_different_concurrency_wait_instead_of_failing(self):
        with tempfile.TemporaryDirectory() as root:
            first, second = worker.Admission(root), worker.Admission(root)
            await first.acquire(guest("a"), 1024, 1, 16384, "first")
            queued = asyncio.create_task(second.acquire(guest("b"), 1024, 1, 16384, "second"))
            await asyncio.sleep(0.1)
            self.assertFalse(queued.done(), "a run allowing one guest waits while another is up")
            first.release(True)
            await asyncio.wait_for(queued, 3)
            second.release(True)

    async def test_a_guest_larger_than_the_budget_still_runs_alone(self):
        with tempfile.TemporaryDirectory() as root:
            alone = worker.Admission(root)
            await asyncio.wait_for(alone.acquire(guest("a"), 32768, 2, 8192, "big"), 3)
            alone.release(True)

    async def test_line_is_first_come_first_served(self):
        with tempfile.TemporaryDirectory() as root:
            holder, big, small = worker.Admission(root), worker.Admission(root), worker.Admission(root)
            await holder.acquire(guest("a"), 6144, 4, 8192, "holder")
            big_waits = asyncio.create_task(big.acquire(guest("b"), 6144, 4, 8192, "big"))
            await asyncio.sleep(0.1)
            small_waits = asyncio.create_task(small.acquire(guest("c"), 1024, 4, 8192, "small"))
            await asyncio.sleep(0.8)
            self.assertFalse(small_waits.done(), "a later small guest does not overtake the first in line")
            holder.release(True)
            await asyncio.wait_for(big_waits, 3)
            await asyncio.wait_for(small_waits, 3)
            big.release(True)
            small.release(True)

    async def test_dead_owner_vm_is_removed_and_its_memory_freed(self):
        with tempfile.TemporaryDirectory() as root:
            old = worker.Admission(root)
            await old.acquire(guest("a"), 8192, 2, 8192, "old")
            old.release(False)
            replacement = worker.Admission(root)
            with patch.object(worker, "remove_owned", new_callable=AsyncMock) as remove:
                await asyncio.wait_for(replacement.acquire(guest("b"), 8192, 2, 8192, "new"), 3)
                remove.assert_awaited_once_with(guest("a"))
            replacement.release(True)

    async def test_vm_that_cannot_be_removed_keeps_its_memory_and_is_retried_later(self):
        with tempfile.TemporaryDirectory() as root:
            old = worker.Admission(root)
            await old.acquire(guest("a"), 8192, 2, 8192, "old")
            old.release(False)
            waiting = worker.Admission(root)
            with patch.object(worker, "remove_owned", new_callable=AsyncMock, side_effect=RuntimeError("still there")) as remove, redirect_stderr(io.StringIO()):
                queued = asyncio.create_task(waiting.acquire(guest("b"), 8192, 2, 8192, "new"))
                await asyncio.sleep(1.2)
                self.assertFalse(queued.done())
                remove.assert_awaited_once()
                queued.cancel()
                await asyncio.gather(queued, return_exceptions=True)
            record = json.loads((Path(root) / f"{guest('a')}.json").read_text())
            self.assertEqual(record["cleanupError"], "still there")

    async def test_an_older_crucibles_slots_count_and_its_dead_owners_are_cleaned_up(self):
        with tempfile.TemporaryDirectory() as root:
            legacy = Path(root) / "harbor"
            legacy.mkdir()
            (legacy / "pool.lock").touch()
            (legacy / "capacity.json").write_text("2")
            held = (legacy / "slot-0.lock").open("a+")
            worker.fcntl.flock(held, worker.fcntl.LOCK_EX | worker.fcntl.LOCK_NB)
            (legacy / "slot-0.json").write_text(json.dumps({"name": guest("a"), "pid": 1}))
            (legacy / "slot-1.lock").touch()
            (legacy / "slot-1.json").write_text(json.dumps({"name": guest("b"), "pid": 1}))
            admission = worker.Admission(Path(root) / "guests")
            with patch.object(worker, "remove_owned", new_callable=AsyncMock) as remove:
                queued = asyncio.create_task(admission.acquire(guest("c"), 6144, 1, 16384, "new"))
                await asyncio.sleep(0.2)
                self.assertFalse(queued.done(), "a slot an older Crucible holds is a running guest")
                remove.assert_awaited_once_with(guest("b"))
                held.close()
                await asyncio.wait_for(queued, 3)
            # Slot 0 was let go without its record, as a worker that died would; both owners are cleaned up.
            self.assertEqual(sorted(path.name for path in legacy.glob("*.json")), ["capacity.json"])
            self.assertEqual(remove.await_count, 2)
            admission.release(True)

    async def test_refuses_unowned_cleanup_names(self):
        with self.assertRaisesRegex(ValueError, "Invalid owned"):
            await worker.remove_owned("user-database")

    async def test_a_guest_that_will_not_stop_is_killed_and_the_worker_reports_it(self):
        session = worker.Worker()
        session.environment = SimpleNamespace(stop=AsyncMock(side_effect=RuntimeError("exec e3199f03 does not exist in container")))
        session.admission = Mock()
        with patch.object(worker, "remove_owned", new_callable=AsyncMock) as remove, redirect_stderr(io.StringIO()) as stderr:
            await session.close()
        remove.assert_awaited_once_with(session.name)
        session.admission.release.assert_called_once_with(True)
        self.assertIn("did not stop cleanly", stderr.getvalue())


class BoundaryTests(unittest.TestCase):
    def test_collection_cannot_escape_via_parent_or_symlink(self):
        with tempfile.TemporaryDirectory() as root:
            workspace = Path(root) / "arm"
            workspace.mkdir()
            (workspace / "outside").symlink_to(Path(root), target_is_directory=True)
            for relative in ("../other-arm", "/etc", "outside"):
                with self.assertRaises(ValueError):
                    worker.workspace_path(workspace, relative)

    def test_upload_rejects_external_links_but_preserves_internal_links(self):
        with tempfile.TemporaryDirectory() as root:
            arm = Path(root) / "arm"
            arm.mkdir()
            (arm / "safe").write_text("assigned")
            (arm / "link").symlink_to("safe")
            worker.validate_upload(arm)
            (arm / "withheld").symlink_to(Path(root) / "other-arm")
            with self.assertRaisesRegex(ValueError, "escapes"):
                worker.validate_upload(arm)


class StagingTests(unittest.TestCase):
    def stage(self, build, excluded=()):
        with tempfile.TemporaryDirectory() as temporary:
            source, staging = Path(temporary) / "source", Path(temporary) / "copy"
            source.mkdir()
            build(source, Path(temporary))
            output = io.StringIO()
            with redirect_stdout(output):
                exec(worker.staging_script(str(source), str(staging), excluded), {})
            files = sorted(str(path.relative_to(staging)) + ("@" if path.is_symlink() else "") for path in staging.rglob("*"))
            return json.loads(output.getvalue()), files

    def test_leaves_out_virtualenvs_and_entries_the_host_unpacker_refuses(self):
        def build(source, outside):
            (source / "deck.html").write_text("slides")
            (source / "assets").mkdir()
            (source / "assets" / "photo.jpg").write_text("jpg")
            (source / "assets" / "same-photo.jpg").symlink_to("photo.jpg")
            venv = source / ".scratch" / "venv"
            (venv / "bin").mkdir(parents=True)
            (venv / "pyvenv.cfg").write_text("home = /usr/bin")
            (venv / "bin" / "python").symlink_to("/usr/bin/python3")
            (source / "absolute").symlink_to(source / "deck.html")
            (source / "escape").symlink_to(outside)
            os.mkfifo(source / "pipe")
        omitted, files = self.stage(build)
        self.assertEqual(omitted, [".scratch/venv (virtualenv)", "absolute (absolute or external link)",
                                   "escape (absolute or external link)", "pipe (special file)"])
        self.assertEqual(files, [".scratch", "assets", "assets/photo.jpg", "assets/same-photo.jpg@", "deck.html"])

    def test_top_level_exclusions_are_not_reported(self):
        def build(source, outside):
            (source / ".runtime").mkdir()
            (source / ".runtime" / "broker.log").write_text("host only")
            (source / "notes.md").write_text("kept")
        omitted, files = self.stage(build, (".runtime", ".context", "input"))
        self.assertEqual(omitted, [])
        self.assertEqual(files, ["notes.md"])


class CollectTests(unittest.IsolatedAsyncioTestCase):
    async def test_downloads_the_staged_copy_and_reports_what_was_left_out(self):
        with tempfile.TemporaryDirectory() as root:
            instance = worker.Worker()
            self.addCleanup(instance.scratch.cleanup)
            instance.workspace = Path(root)
            (instance.workspace / "source").mkdir()
            commands = []

            async def run(command, **kwargs):
                commands.append(command)
                return SimpleNamespace(return_code=0, stdout='[".venv (virtualenv)"]\n', stderr="")

            async def download(guest, local):
                Path(local).mkdir(parents=True)
                (Path(local) / "deck.html").write_text("slides")

            instance.environment = SimpleNamespace(exec=run, download_dir=AsyncMock(side_effect=download))
            result = await instance.collect("source")
            self.assertEqual(result, {"omitted": [".venv (virtualenv)"]})
            copy = instance.environment.download_dir.await_args.args[0]
            self.assertTrue(copy.startswith("/run/crucible/collect-"))
            self.assertIn("/workspace/source", commands[0])
            self.assertTrue(any(command == f"rm -rf -- {copy}" for command in commands))
            self.assertEqual((instance.workspace / "source" / "deck.html").read_text(), "slides")

    async def test_download_failure_names_the_collected_path(self):
        with tempfile.TemporaryDirectory() as root:
            instance = worker.Worker()
            self.addCleanup(instance.scratch.cleanup)
            instance.workspace = Path(root)
            (instance.workspace / "source").mkdir()

            async def run(command, **kwargs):
                return SimpleNamespace(return_code=0, stdout="[]\n", stderr="")

            instance.environment = SimpleNamespace(exec=run, download_dir=AsyncMock(side_effect=RuntimeError("tar exited 2")))
            with self.assertRaisesRegex(RuntimeError, "Could not copy source out of the guest: tar exited 2"):
                await instance.collect("source")


class SupervisorTests(unittest.TestCase):
    def run_supervisor(self, waits, oom_kills=0):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            group = root / "cgroup"
            group.mkdir()
            (root / "stdin").write_text("")
            for name, value in {"memory.events": f"oom 1\noom_kill {oom_kills}\n", "memory.max": "768", "memory.peak": "700"}.items():
                (group / name).write_text(value)
            process = Mock()
            process.wait.side_effect = waits
            with patch.object(subprocess, "Popen", return_value=process) as spawn, patch.object(worker.os, "killpg"):
                exec(worker.execution_script(str(root), str(group), "echo ok", 2, {"HOME": "/home/agent"}), {})
            self.assertEqual((group / "cgroup.kill").read_text(), "1")
            entry = spawn.call_args.args[0][2]
            self.assertLess(entry.index("cgroup.procs"), entry.index("/cancelled"))
            self.assertLess(entry.index("/cancelled"), entry.index("setpriv"))
            self.assertIn("--bounding-set=-all", entry)
            self.assertIn("--no-new-privs", entry)
            return json.loads((root / "result").read_text())

    def test_oom_is_confirmed_by_kernel_counter_and_overrides_timeout(self):
        result = self.run_supervisor([subprocess.TimeoutExpired("agent", 2), -9, -9], oom_kills=1)
        self.assertEqual(result, {"code": 137, "timedOut": False, "memory": {"limitBytes": 768, "peakBytes": 700, "oomKilled": True}})

    def test_timeout_and_arbitrary_sigkill_are_distinct(self):
        timeout = self.run_supervisor([subprocess.TimeoutExpired("agent", 2), -9, -9])
        killed = self.run_supervisor([-9, -9])
        self.assertTrue(timeout["timedOut"])
        self.assertFalse(timeout["memory"]["oomKilled"])
        self.assertFalse(killed["timedOut"])
        self.assertFalse(killed["memory"]["oomKilled"])

    def test_success_still_kills_detached_descendants(self):
        result = self.run_supervisor([0, 0])
        self.assertEqual(result["code"], 0)
        self.assertFalse(result["memory"]["oomKilled"])


class StreamTests(unittest.IsolatedAsyncioTestCase):
    async def test_execute_requires_memory_isolation(self):
        session = worker.Worker()
        session.environment = SimpleNamespace(exec=AsyncMock())
        try:
            with self.assertRaisesRegex(RuntimeError, "memory isolation"):
                await session.execute({"id": 1, "command": "ignored"})
            session.environment.exec.assert_not_called()
        finally:
            session.scratch.cleanup()

    async def test_failed_poll_kills_workload_before_cancelling_transport(self):
        session = worker.Worker()
        session.memory_limit = 768 * 1024 * 1024
        started = asyncio.Event()
        commands = []

        async def execute(command, **kwargs):
            commands.append(command)
            if "start_new_session" in command:
                started.set()
                try:
                    await asyncio.Event().wait()
                except asyncio.CancelledError:
                    self.assertIn("cgroup.kill", commands[-1])
                    raise
            return SimpleNamespace(return_code=0, stdout="", stderr="")

        async def failed_read(*args):
            await started.wait()
            raise RuntimeError("lost transport")

        session.environment = SimpleNamespace(exec=execute, upload_file=AsyncMock())
        session.read_output = failed_read
        try:
            with self.assertRaisesRegex(RuntimeError, "lost transport"):
                await session.execute({"id": 1, "command": "ignored"})
            self.assertIn("/cancelled; echo 1 >", commands[-1])
            self.assertIn("cgroup.kill", commands[-1])
        finally:
            session.scratch.cleanup()

    async def test_transient_output_timeout_preserves_offsets_and_running_command(self):
        session = worker.Worker()
        session.memory_limit = 768 * 1024 * 1024
        finish = asyncio.Event()
        stdout_reads = []
        stderr_reads = 0
        cancelled = False

        async def execute(command, **kwargs):
            nonlocal stderr_reads, cancelled
            if "start_new_session" in command:
                try:
                    await finish.wait()
                except asyncio.CancelledError:
                    cancelled = True
                    raise
            elif "base64" in command and "stdout" in command:
                stdout_reads.append(command)
                if len(stdout_reads) == 2:
                    raise RuntimeError("Command timed out after 30 seconds")
                data = {1: b"first", 3: b"last"}.get(len(stdout_reads), b"")
                return SimpleNamespace(return_code=0, stdout=base64.b64encode(data).decode(), stderr="")
            elif "base64" in command and "stderr" in command:
                stderr_reads += 1
                if stderr_reads == 2:
                    finish.set()
                    await asyncio.sleep(0)
            if command.startswith("cat /tmp/crucible-exec-"):
                return SimpleNamespace(return_code=0, stdout=json.dumps({"code": 0, "timedOut": False, "memory": {"limitBytes": session.memory_limit, "peakBytes": 1024, "oomKilled": False}}), stderr="")
            return SimpleNamespace(return_code=0, stdout="", stderr="")

        session.environment = SimpleNamespace(exec=execute, upload_file=AsyncMock())
        events = []
        try:
            with patch.object(worker, "emit", events.append), patch.object(worker, "OUTPUT_READ_RETRY_SECONDS", 0):
                result = await session.execute({"id": 1, "command": "ignored"})
            self.assertEqual(result["stdout"], "firstlast")
            self.assertEqual([event["data"] for event in events], ["first", "last"])
            self.assertEqual(stdout_reads[1], stdout_reads[2])
            self.assertTrue(all(command.startswith("/usr/bin/python3 -I -c ") for command in stdout_reads))
            self.assertIn("f.seek(5)", stdout_reads[2])
            self.assertIn("f.seek(9)", stdout_reads[3])
            self.assertFalse(cancelled)
        finally:
            session.scratch.cleanup()

    async def test_persistent_output_timeout_reports_vm_and_stops_retrying(self):
        session = worker.Worker()
        session.memory_limit = 768 * 1024 * 1024
        session.environment = SimpleNamespace(exec=AsyncMock(side_effect=RuntimeError("Command timed out after 30 seconds")))
        try:
            with patch.object(worker, "OUTPUT_READ_RETRY_SECONDS", 0):
                with self.assertRaisesRegex(RuntimeError, f"Reading stderr from VM {session.name}.*3 attempts.*vminitd.log.*runtime.memoryMb"):
                    await session.read_output("/tmp/output", "stderr", 17)
            self.assertEqual(session.environment.exec.await_count, 3)
        finally:
            session.scratch.cleanup()

    async def test_output_errors_other_than_transport_timeouts_are_not_retried(self):
        session = worker.Worker()
        session.memory_limit = 768 * 1024 * 1024
        try:
            for error in (RuntimeError("Guest provisioning failed: permission denied"), asyncio.CancelledError()):
                session.environment = SimpleNamespace(exec=AsyncMock(side_effect=error))
                with self.assertRaises(type(error)):
                    await session.read_output("/tmp/output", "stdout", 0)
                session.environment.exec.assert_awaited_once()
        finally:
            session.scratch.cleanup()

    async def test_command_finishing_between_stream_reads_is_fully_drained(self):
        session = worker.Worker()
        session.memory_limit = 768 * 1024 * 1024
        finish = asyncio.Event()
        reads = 0

        async def execute(command, **kwargs):
            nonlocal reads
            if "start_new_session" in command:
                await finish.wait()
            elif "base64" in command and "stdout" in command:
                reads += 1
                data = b"grok-4.7-low - Grok 4.7 Low\n" if reads == 2 else b""
                return SimpleNamespace(return_code=0, stdout=base64.b64encode(data).decode(), stderr="")
            elif "base64" in command and "stderr" in command:
                # The process writes its final stdout after stdout was polled,
                # while the worker is still waiting for the stderr read.
                finish.set()
                await asyncio.sleep(0)
            if command.startswith("cat /tmp/crucible-exec-"):
                return SimpleNamespace(return_code=0, stdout=json.dumps({"code": 0, "timedOut": False, "memory": {"limitBytes": session.memory_limit, "peakBytes": 1024, "oomKilled": False}}), stderr="")
            return SimpleNamespace(return_code=0, stdout="", stderr="")

        session.environment = SimpleNamespace(exec=execute, upload_file=AsyncMock())
        events = []
        try:
            with patch.object(worker, "emit", events.append):
                result = await session.execute({"id": 1, "command": "ignored"})
            self.assertEqual(result["stdout"], "grok-4.7-low - Grok 4.7 Low\n")
            self.assertEqual("".join(event["data"] for event in events), result["stdout"])
        finally:
            session.scratch.cleanup()

    async def test_stopping_stdin_reader_does_not_cancel_vm_cleanup(self):
        parent = Mock()
        reader = asyncio.StreamReader()
        task = asyncio.create_task(worker.read_requests(reader, asyncio.Queue(), parent))
        await asyncio.sleep(0)
        task.cancel()
        await task
        parent.cancel.assert_not_called()

    async def test_utf8_character_split_between_reads_is_not_corrupted(self):
        session = worker.Worker()
        session.memory_limit = 768 * 1024 * 1024
        packets = [b"\xe2", b"\x82\xac", b""]

        async def execute(command, **kwargs):
            if "base64" in command and "stdout" in command:
                return SimpleNamespace(return_code=0, stdout=base64.b64encode(packets.pop(0)).decode(), stderr="")
            if command.startswith("cat /tmp/crucible-exec-"):
                return SimpleNamespace(return_code=0, stdout=json.dumps({"code": 0, "timedOut": False, "memory": {"limitBytes": session.memory_limit, "peakBytes": 1024, "oomKilled": False}}), stderr="")
            return SimpleNamespace(return_code=0, stdout="", stderr="")

        session.environment = SimpleNamespace(exec=execute, upload_file=AsyncMock())
        events = []
        try:
            with patch.object(worker, "emit", events.append):
                result = await session.execute({"id": 1, "command": "ignored"})
            self.assertEqual(result["stdout"], "€")
            self.assertEqual([event["data"] for event in events], ["€"])
        finally:
            session.scratch.cleanup()


if __name__ == "__main__":
    unittest.main()
