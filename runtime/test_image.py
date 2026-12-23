import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import image


class ImageTests(unittest.TestCase):
    def test_selects_newest_stable_across_path(self):
        with tempfile.TemporaryDirectory() as root:
            folders = []
            for version in ["0.9.9", "0.11.0-alpha.1", "0.10.0"]:
                folder = Path(root) / version
                folder.mkdir()
                folders.append(str(folder))
                binary = folder / "codex"
                binary.write_text(f"#!/bin/sh\necho codex-cli {version}\n")
                binary.chmod(0o755)
            with patch.dict(os.environ, PATH=os.pathsep.join(folders)):
                self.assertEqual(image.host_version("codex"), "0.10.0")
                self.assertEqual(image.host_version("claude"), "latest")
            with patch.dict(os.environ, PATH=folders[1]):
                with self.assertRaisesRegex(RuntimeError, "stable codex"):
                    image.host_version("codex")

    @patch("image.subprocess.run")
    @patch("image.host_version", side_effect=["0.10.0", "2.1.1", "0.10.0", "2.1.2"])
    def test_cached_image_and_upgrade(self, versions, run):
        run.return_value.returncode = 0
        cached = image.ensure_image()
        run.assert_called_once_with(["container", "image", "inspect", cached], capture_output=True)
        run.return_value.returncode = 1
        updated = image.ensure_image()
        self.assertNotEqual(cached, updated)
        args = run.call_args.args[0]
        self.assertIn(updated, args)
        self.assertIn("CLAUDE_VERSION=2.1.2", args)
        self.assertIn("CODEX_VERSION=0.10.0", args)
        self.assertTrue(run.call_args.kwargs["check"])
