"""Select a Linux guest image matching the stable CLIs on the host PATH."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parent


def host_version(command):
    paths = {Path(folder) / command for folder in os.get_exec_path() if os.path.isabs(folder)}
    binaries = {path.resolve() for path in paths if path.is_file() and os.access(path, os.X_OK)}
    versions = []
    for binary in binaries:
        try:
            output = subprocess.check_output([binary, "--version"], text=True, timeout=10)
        except (OSError, subprocess.SubprocessError):
            continue
        match = re.match(r"^(?:codex-cli )?(\d+\.\d+\.\d+)(?:\s|$)", output)
        if match:
            versions.append(match[1])
    if binaries and not versions:
        raise RuntimeError(f"No readable stable {command} version on PATH")
    return max(versions, key=lambda version: tuple(map(int, version.split("."))), default="latest")


def ensure_image():
    base = json.loads((ROOT / "image.json").read_text())["name"]
    codex, claude = host_version("codex"), host_version("claude")
    image = f"{base}-codex-{codex}-claude-{claude}"
    if subprocess.run(["container", "image", "inspect", image], capture_output=True).returncode:
        subprocess.run(["container", "build", "--progress", "plain", "-t", image,
                        "--build-arg", f"CODEX_VERSION={codex}", "--build-arg", f"CLAUDE_VERSION={claude}",
                        "-f", str(ROOT / "Dockerfile"), str(ROOT)], check=True, stdout=sys.stderr)
    return image


if __name__ == "__main__":
    print(ensure_image())
