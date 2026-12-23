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
    """HTTPS download, trying three ways so it works on locked-down PCs:
    1. Python with Windows' certificates;
    2. Python with the certificates bundled in the exe;
    3. Windows' own curl.exe (uses the same certificates as your browser, including
       ones added by antivirus HTTPS scanning)."""
    errors = []
    req = urllib.request.Request(url, headers={"User-Agent": "PremiereAutostage-updater"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.read()
    except Exception as e:
        errors.append(f"python: {type(e).__name__}: {e}")
    try:
        import ssl
        import certifi
        if os.path.exists(certifi.where()):
            ctx = ssl.create_default_context(cafile=certifi.where())
            with urllib.request.urlopen(req, timeout=timeout, context=ctx) as resp:
                return resp.read()
        errors.append("bundled certificates: missing")
    except Exception as e:
        errors.append(f"bundled certificates: {type(e).__name__}: {e}")
    curl = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "curl.exe")
    if os.path.exists(curl):
        try:
            out = subprocess.run([curl, "-sSfL", "--max-time", str(int(timeout)), url],
                                 capture_output=True, timeout=timeout + 10,
                                 creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            if out.returncode == 0:
                return out.stdout
            errors.append(f"curl: {out.stderr.decode('utf-8', 'replace').strip()[:150]}")
        except Exception as e:
            errors.append(f"curl: {type(e).__name__}: {e}")
    else:
        errors.append("curl: not on this PC")
    raise ConnectionError("; ".join(errors))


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
    launch(exe)


def launch(exe, args=(), clean: bool = True):
    """Start `exe` as a separate, fresh program (the way an update restarts the tool)."""
    subprocess.Popen([str(exe), *args], close_fds=True, env=clean_env() if clean else None,
                     creationflags=getattr(subprocess, "DETACHED_PROCESS", 0))


def clean_env(env=None) -> dict:
    """Environment for starting the new exe as a fresh program.

    A PyInstaller onefile exe started from another one inherits its internal
    variables and then looks for its files in the OLD exe's temp folder, which is
    deleted as the old one exits ("Failed to start embedded python interpreter").
    """
    env = dict(os.environ if env is None else env)
    for k in list(env):
        if k.startswith("_PYI_") or k.startswith("_MEIPASS") or k == "_PYIBoot_SPLASH":
            del env[k]
    env["PYINSTALLER_RESET_ENVIRONMENT"] = "1"
    return env
