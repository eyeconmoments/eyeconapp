"""One-time install of the Autostage Bridge panel into Premiere (current user only)."""
from __future__ import annotations

import shutil
from pathlib import Path

from . import paths

EXT_ID = "com.eyecon.autostage.bridge"
CSXS_VERSIONS = ("9", "10", "11", "12", "13", "14", "15")  # 2023 uses CSXS.11, 2024+ use 12+; extra keys are harmless


def install_dir() -> Path:
    return paths.appdata() / "Adobe" / "CEP" / "extensions" / EXT_ID


def installed_version() -> str | None:
    import re
    m = install_dir() / "CSXS" / "manifest.xml"
    if not m.exists():
        return None
    found = re.search(r'ExtensionBundleVersion="([^"]+)"', m.read_text(encoding="utf-8"))
    return found.group(1) if found else "?"


def bundled_version() -> str:
    import re
    text = (paths.panel_source() / "CSXS" / "manifest.xml").read_text(encoding="utf-8")
    return re.search(r'ExtensionBundleVersion="([^"]+)"', text).group(1)


def debug_mode_enabled() -> dict:
    import winreg
    out = {}
    for v in CSXS_VERSIONS:
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, rf"Software\Adobe\CSXS.{v}") as k:
                out[v] = winreg.QueryValueEx(k, "PlayerDebugMode")[0]
        except OSError:
            out[v] = None
    return out


def panel_changed() -> bool:
    """True if any installed panel file differs from the bundled one (content hash, not version)."""
    import hashlib
    src = paths.panel_source()
    dst = install_dir()
    if not dst.exists():
        return False  # not installed; offer_install handles that separately
    for rel in src.rglob("*"):
        if rel.is_dir():
            continue
        installed = dst / rel.relative_to(src)
        if not installed.exists():
            return True
        if hashlib.sha256(rel.read_bytes()).digest() != hashlib.sha256(installed.read_bytes()).digest():
            return True
    return False


def install() -> list[str]:
    """Copies the panel and allows unsigned panels. Returns log lines."""
    import winreg
    log = []
    dest = install_dir()
    if dest.exists():
        shutil.rmtree(dest)
    shutil.copytree(paths.panel_source(), dest)
    log.append(f"Copied panel to {dest}")
    for v in CSXS_VERSIONS:
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, rf"Software\Adobe\CSXS.{v}") as k:
            winreg.SetValueEx(k, "PlayerDebugMode", 0, winreg.REG_SZ, "1")
    log.append("Allowed unsigned panels for your Windows user (PlayerDebugMode=1, CSXS 9-12)")
    log.append("Now restart Premiere, then open Window > Extensions (Legacy on newer Premiere) > Autostage Bridge.")
    return log
