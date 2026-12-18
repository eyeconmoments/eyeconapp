"""Where things live, both when run from source and from the PyInstaller .exe."""
from __future__ import annotations

import ctypes
import os
import sys
from pathlib import Path

APP_NAME = "PremiereAutostage"
from .build_info import BUILD as _BUILD

APP_VERSION = f"0.7.0 build {_BUILD} (all tracks + final sweep)"


def resource_dir() -> Path:
    """Folder holding bundled files (cep_panel/, app/jsx/)."""
    if getattr(sys, "frozen", False):
        return Path(getattr(sys, "_MEIPASS"))
    return Path(__file__).resolve().parent.parent


def jsx_library() -> str:
    return (resource_dir() / "app" / "jsx" / "autostage.jsx").read_text(encoding="utf-8")


def panel_source() -> Path:
    return resource_dir() / "cep_panel"


def appdata() -> Path:
    return Path(os.environ.get("APPDATA") or Path.home() / "AppData" / "Roaming")


def bridge_info_file() -> Path:
    return appdata() / APP_NAME / "bridge.json"


def documents() -> Path:
    """The real Documents folder (follows OneDrive redirection)."""
    if os.name == "nt":
        buf = ctypes.create_unicode_buffer(260)
        if ctypes.windll.shell32.SHGetFolderPathW(None, 5, None, 0, buf) == 0:  # CSIDL_PERSONAL
            return Path(buf.value)
    return Path.home() / "Documents"


def output_root() -> Path:
    p = documents() / APP_NAME
    p.mkdir(parents=True, exist_ok=True)
    return p
