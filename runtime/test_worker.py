import asyncio
import base64
from contextlib import contextmanager, redirect_stderr, redirect_stdout
import io
import json
import os
import subprocess
from pathlib import Path
import tarfile
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, Mock, patch

import worker


class PoolTests(unittest.IsolatedAsyncioTestCase):
    async def test_capacity_applies_across_sessions_and_queue_cancellation(self):
        with tempfile.TemporaryDirectory() as root:
            slots = [worker.Slot(Path(root), settle=0) for _ in range(3)]
            await slots[0].acquire(2, "crucible-" + "a" * 32)
            await slots[1].acquire(2, "crucible-" + "b" * 32)
            queued = asyncio.create_task(slots[2].acquire(2, "crucible-" + "c" * 32))
            await asyncio.sleep(0.05)
            self.assertFalse(queued.done())
            queued.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await queued
            self.assertIsNone(slots[2].handle)
            for slot in slots:
                slot.release(True)

    async def test_a_guest_with_another_capacity_waits_until_the_pool_is_empty(self):
        with tempfile.TemporaryDirectory() as root:
            first, other, late = (worker.Slot(Path(root), settle=0) for _ in range(3))
            capacity = lambda: json.loads((Path(root) / "capacity.json").read_text())
            await first.acquire(2, "crucible-" + "a" * 32)
            waiting = asyncio.create_task(other.acquire(1, "crucible-" + "b" * 32))
            await asyncio.sleep(0.05)
            # It asks for the running capacity and a slot is free, but the other guest was first in line.
            behind = asyncio.create_task(late.acquire(2, "crucible-" + "c" * 32))
            await asyncio.sleep(0.3)
            self.assertFalse(waiting.done() or behind.done())
            self.assertEqual(capacity(), 2)
            first.release(True)
            await asyncio.wait_for(waiting, 3)
            self.assertEqual(capacity(), 1)
            self.assertFalse(behind.done())
            other.release(True)
            await asyncio.wait_for(behind, 3)
            self.assertEqual(capacity(), 2)
            late.release(True)

    async def test_stale_owned_vm_removed_before_reusing_its_slot(self):
        with tempfile.TemporaryDirectory() as root:
            old = worker.Slot(Path(root), settle=0)
            name = "crucible-" + "a" * 32
            await old.acquire(1, name)
            old.release(False)
            replacement = worker.Slot(Path(root), settle=0)
            with patch.object(worker, "remove_owned", new_callable=AsyncMock) as remove:
                await replacement.acquire(1, "crucible-" + "b" * 32)
                remove.assert_awaited_once_with(name)
            replacement.release(True)

    async def test_a_waiting_guest_leaves_a_ticket_until_it_gets_a_slot(self):
        with tempfile.TemporaryDirectory() as root:
            first, second = worker.Slot(Path(root), settle=0), worker.Slot(Path(root), settle=0)
            await first.acquire(1, "crucible-" + "a" * 32, "ab-1/p-a")
            self.assertEqual(json.loads((Path(root) / "slot-0.json").read_text())["label"], "ab-1/p-a")
            (Path(root) / "waiting-crucible-dead.json").write_text(json.dumps({"name": "dead", "pid": subprocess.run(["true"]).returncode or 999999}))
            queued = asyncio.create_task(second.acquire(1, "crucible-" + "b" * 32, "ab-2/p-b"))
            await asyncio.sleep(0.1)
            tickets = sorted(path.name for path in Path(root).glob("waiting-*.json"))
            self.assertEqual(tickets, ["waiting-crucible-" + "b" * 32 + ".json"], "a dead worker's ticket is swept")
            self.assertEqual(json.loads((Path(root) / tickets[0]).read_text())["label"], "ab-2/p-b")
            first.release(True)
            await asyncio.wait_for(queued, 3)
            self.assertEqual(list(Path(root).glob("waiting-*.json")), [])
            second.release(True)

    async def test_a_free_slot_goes_to_the_highest_priority_then_to_the_longest_wait(self):
        with tempfile.TemporaryDirectory() as root:
            holder = worker.Slot(Path(root), settle=0)
            await holder.acquire(1, "crucible-" + "0" * 32)
            order = []

            async def guest(digit, priority):
                slot = worker.Slot(Path(root), settle=0)
                await slot.acquire(1, "crucible-" + digit * 32, priority=priority)
                order.append(digit)
                slot.release(True)

            guests = []
            for digit, priority in [("f", 5), ("a", 5), ("b", 40), ("c", 99)]:
                guests.append(asyncio.create_task(guest(digit, priority)))
                await asyncio.sleep(0.01)
            holder.release(True)
            await asyncio.wait_for(asyncio.gather(*guests), 10)
            self.assertEqual(order, ["c", "b", "f", "a"])

    async def test_guests_that_arrive_together_queue_before_any_takes_a_slot(self):
        with tempfile.TemporaryDirectory() as root:
            short, long = (worker.Slot(Path(root), settle=0.3) for _ in range(2))
            first = asyncio.create_task(short.acquire(1, "crucible-" + "a" * 32, priority=1))
            await asyncio.sleep(0.1)
            await asyncio.wait_for(long.acquire(1, "crucible-" + "b" * 32, priority=2), 3)
            self.assertFalse(first.done())
            long.release(True)
            await asyncio.wait_for(first, 3)
            short.release(True)

    async def test_a_dead_workers_ticket_does_not_hold_the_queue_even_if_its_pid_is_reused(self):
        with tempfile.TemporaryDirectory() as root:
            ticket = Path(root) / "waiting-crucible-dead.json"
            ticket.write_text(json.dumps({"name": "dead", "pid": os.getpid(), "priority": 99, "since": 0}))
            slot = worker.Slot(Path(root), settle=0)
            await asyncio.wait_for(slot.acquire(1, "crucible-" + "a" * 32), 3)
            self.assertFalse(ticket.exists())
            slot.release(True)

    async def test_refuses_unowned_cleanup_names(self):
        with self.assertRaisesRegex(ValueError, "Invalid owned"):
            await worker.remove_owned("user-database")

    async def test_a_guest_that_will_not_stop_is_killed_and_the_worker_reports_it(self):
        session = worker.Worker()
        session.environment = SimpleNamespace(stop=AsyncMock(side_effect=RuntimeError("exec e3199f03 does not exist in container")))
        session.slot = Mock()
        with patch.object(worker, "remove_owned", new_callable=AsyncMock) as remove, redirect_stderr(io.StringIO()) as stderr:
            await session.close()
        remove.assert_awaited_once_with(session.name)
        session.slot.release.assert_called_once_with(True)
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


@contextmanager
def case_sensitive_directory():
    """A folder that tells File from file, as a guest's disk does; on a Mac that takes a disk image."""
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        (root / "probe").touch()
        if not (root / "PROBE").exists():
            yield root
            return
        image, volume = root / "disk.sparseimage", root / "volume"
        subprocess.run(["hdiutil", "create", "-quiet", "-size", "20m", "-type", "SPARSE", "-fs", "Case-sensitive HFS+", image], check=True)
        subprocess.run(["hdiutil", "attach", "-quiet", "-nobrowse", "-mountpoint", volume, image], check=True)
        try:
            yield volume
        finally:
            subprocess.run(["hdiutil", "detach", "-quiet", "-force", volume], check=True)


class StagingTests(unittest.TestCase):
    def stage(self, build, excluded=(), directory=tempfile.TemporaryDirectory):
        with directory() as temporary:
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

    def test_keeps_one_of_the_names_a_mac_cannot_tell_apart(self):
        def build(source, outside):
            # Debian 12's libcharls2, which Blender pulls in.
            (source / "libcharls.so.2.4.1").write_text("library")
            (source / "libcharls.so.2").symlink_to("libcharls.so.2.4.1")
            (source / "libCharLS.so.2").symlink_to("libcharls.so.2")
            (source / "Notes.md").symlink_to("notes.md")
            (source / "notes.md").write_text("a real file wins over a link")
            (source / "A").mkdir()
            (source / "A" / "same").write_text("other folder")
            (source / "same").write_text("no clash across folders")
        omitted, files = self.stage(build, directory=case_sensitive_directory)
        self.assertEqual(omitted, ["Notes.md (same name as notes.md on a Mac)", "libCharLS.so.2 (same name as libcharls.so.2 on a Mac)"])
        self.assertEqual(files, ["A", "A/same", "libcharls.so.2.4.1", "libcharls.so.2@", "notes.md", "same"])

    def test_top_level_exclusions_are_not_reported(self):
        def build(source, outside):
            (source / ".runtime").mkdir()
            (source / ".runtime" / "broker.log").write_text("host only")
            (source / "notes.md").write_text("kept")
        omitted, files = self.stage(build, (".runtime", ".context", "input"))
        self.assertEqual(omitted, [])
        self.assertEqual(files, ["notes.md"])


class CollectTests(unittest.IsolatedAsyncioTestCase):
    async def collect(self, tar):
        """Collects from a guest whose tar is the shell script `tar`; returns the workspace, the kept archive and the outcome."""
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        instance = worker.Worker()
        self.addCleanup(instance.scratch.cleanup)
        instance.workspace = root / "workspace"
        (instance.workspace / "source").mkdir(parents=True)
        self.commands = []

        async def run(command, **kwargs):
            self.commands.append(command)
            return SimpleNamespace(return_code=0, stdout='[".venv (virtualenv)"]\n', stderr="")

        instance.environment = SimpleNamespace(exec=run)
        spawn = asyncio.create_subprocess_exec

        async def guest(*command, **kwargs):
            self.guest_command = command
            return await spawn("/bin/sh", "-c", tar, **kwargs)

        keep = root / "logs" / "uncollected.tar"
        with patch.object(worker.asyncio, "create_subprocess_exec", guest):
            try:
                outcome = await instance.collect("source", str(keep))
            except RuntimeError as error:
                outcome = str(error)
        self.assertEqual([path.name for path in instance.workspace.iterdir()], ["source"])
        return instance.workspace / "source", keep, outcome

    def archive(self, *members):
        path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "guest.tar"
        with tarfile.open(path, "w") as tar:
            for name, link in members:
                entry = tarfile.TarInfo(name)
                if link:
                    entry.type, entry.linkname = tarfile.SYMTYPE, link
                tar.addfile(entry)
        return f"cat {path}"

    async def test_downloads_the_staged_copy_and_reports_what_was_left_out(self):
        source, keep, outcome = await self.collect(self.archive(("./deck.html", None)))
        self.assertEqual(outcome, {"omitted": [".venv (virtualenv)"]})
        copy = self.guest_command[-2]
        self.assertTrue(copy.startswith("/run/crucible/collect-"))
        self.assertIn("/workspace/source", self.commands[0])
        self.assertIn(f"rm -rf -- {copy}", self.commands)
        self.assertTrue((source / "deck.html").exists())
        self.assertFalse(keep.exists())

    async def test_a_failed_tar_names_the_collected_path_and_its_error(self):
        _, keep, outcome = await self.collect("echo 'disk trouble' >&2; exit 2")
        self.assertEqual(outcome, "Could not copy source out of the guest: tar exited 2: disk trouble")
        self.assertFalse(keep.exists())

    async def test_an_archive_that_cannot_be_unpacked_is_kept_with_the_reason(self):
        _, keep, outcome = await self.collect(self.archive(("./render.png", None), ("./escape", "../../outside")))
        self.assertRegex(outcome, "Could not copy source out of the guest: .*escape.*outside the destination")
        self.assertIn(f"The files are kept in {keep}", outcome)
        with tarfile.open(keep) as tar:
            self.assertEqual(tar.getnames(), ["./render.png", "./escape"])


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

    async def test_memory_samples_leave_out_reclaimable_cache_and_never_fail_the_run(self):
        session = worker.Worker()
        session.memory_limit = 1000
        try:
            session.environment = SimpleNamespace(exec=AsyncMock(return_value=SimpleNamespace(return_code=0, stdout="700\n900\n300\n", stderr="")))
            self.assertEqual(await session.read_memory("/cgroup"), {"usedBytes": 400, "peakBytes": 900, "limitBytes": 1000})
            for broken in (SimpleNamespace(return_code=1, stdout="", stderr="gone"), SimpleNamespace(return_code=0, stdout="700\n", stderr="")):
                session.environment = SimpleNamespace(exec=AsyncMock(return_value=broken))
                self.assertIsNone(await session.read_memory("/cgroup"))
            session.environment = SimpleNamespace(exec=AsyncMock(side_effect=RuntimeError("Command timed out after 10 seconds")))
            self.assertIsNone(await session.read_memory("/cgroup"))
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
