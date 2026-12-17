"""Self-update from the fixed GitHub release "autostage-latest".

Each build uploads PremiereAutostage.exe and version.json (build number,
sha256, notes) to that release. On start the tool compares build numbers; if
there's a newer one it downloads it next to itself, checks the sha256, renames
the running exe to *.old.exe (Windows allows renaming a running program),
puts the new one in its place and restarts. The .old.exe is deleted next start.
Nothing about you or your project is sent; it's a plain file download.
"""
from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

from . import build_info

BASE = "https://github.com/eyeconmoments/eyeconapp/releases/download/autostage-latest/"
EXE_NAME = "PremiereAutostage.exe"


def current_build() -> int:
    return int(build_info.BUILD or 0)


def running_exe() -> Path | None:
    return Path(sys.executable) if getattr(sys, "frozen", False) else None


def cleanup_old():
    exe = running_exe()
    if exe:
        old = exe.with_name(exe.stem + ".old.exe")
        try:
            if old.exists():
                old.unlink()
        except OSError:
            pass  # still locked; try again next start


def _get(url: str, timeout: float) -> bytes:
    """HTTPS download. Uses Windows' certificates first; if those can't verify
    GitHub (old or locked-down PCs), falls back to the certificates bundled in the exe."""
    import ssl
    req = urllib.request.Request(url, headers={"User-Agent": "PremiereAutostage-updater"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.read()
    except urllib.error.URLError as e:
        if not isinstance(getattr(e, "reason", None), ssl.SSLError):
            raise
        import certifi
        ctx = ssl.create_default_context(cafile=certifi.where())
        with urllib.request.urlopen(req, timeout=timeout, context=ctx) as resp:
            return resp.read()


def check() -> dict | None:
    """The newer release's version.json, or None if up to date / can't tell."""
    info = json.loads(_get(BASE + "version.json", 15).decode("utf-8-sig"))
    return info if int(info.get("build", 0)) > current_build() else None


def install(info: dict, log=lambda s: None) -> None:
    """Download, verify, swap, restart. Raises on any problem (the old exe stays)."""
    exe = running_exe()
    if not exe:
        raise RuntimeError("Running from source - update with git instead.")
    log(f"Downloading build {info['build']}...")
    data = _get(BASE + EXE_NAME, 300)
    digest = hashlib.sha256(data).hexdigest()
    if digest != info.get("sha256"):
        raise RuntimeError("The download was damaged (checksum mismatch). Try again later.")
    new = exe.with_name(exe.stem + ".new.exe")
    old = exe.with_name(exe.stem + ".old.exe")
    new.write_bytes(data)
    if old.exists():
        old.unlink()
    os.replace(exe, old)          # rename the running exe out of the way
    try:
        os.replace(new, exe)
    except OSError:
        os.replace(old, exe)      # put the old one back
        raise
    log("Restarting...")
    subprocess.Popen([str(exe)], close_fds=True, creationflags=getattr(subprocess, "DETACHED_PROCESS", 0))
