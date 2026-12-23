"""Put the tool in a permanent place with Start menu and desktop shortcuts.

Windows won't let a program pin itself to the taskbar; the user does that once
(right-click the running button, or the Start menu entry > Pin to taskbar).
Because updates replace the exe in place, the pin keeps working afterwards.
"""
from __future__ import annotations

import os
import shutil
import sys
from pathlib import Path

from . import paths, taskbar

SHORTCUT_NAME = "Premiere Autostage.lnk"


def install_dir() -> Path:
    base = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
    return Path(base) / "Programs" / paths.APP_NAME


def installed_exe() -> Path:
    return install_dir() / "PremiereAutostage.exe"


def is_installed_copy() -> bool:
    """Is this the copy in the permanent folder (or running from source)?"""
    if not getattr(sys, "frozen", False):
        return True
    try:
        return Path(sys.executable).resolve() == installed_exe().resolve()
    except OSError:
        return False


def _special_folder(csidl: int) -> Path:
    from win32com.shell import shell
    return Path(shell.SHGetFolderPath(0, csidl, 0, 0))


def make_shortcut(lnk: Path, exe: Path) -> None:
    import pythoncom
    from win32com.propsys import propsys, pscon
    from win32com.shell import shell
    link = pythoncom.CoCreateInstance(shell.CLSID_ShellLink, None, pythoncom.CLSCTX_INPROC_SERVER,
                                      shell.IID_IShellLink)
    link.SetPath(str(exe))
    link.SetWorkingDirectory(str(exe.parent))
    link.SetIconLocation(str(exe), 0)
    link.SetDescription("Premiere Autostage: new stage, Lumetri Auto, Warp, render")
    store = link.QueryInterface(propsys.IID_IPropertyStore)
    store.SetValue(pscon.PKEY_AppUserModel_ID, propsys.PROPVARIANTType(taskbar.APP_ID))
    store.Commit()
    lnk.parent.mkdir(parents=True, exist_ok=True)
    link.QueryInterface(pythoncom.IID_IPersistFile).Save(str(lnk), 0)


def shortcut_places() -> list[Path]:
    from win32com.shell import shellcon
    return [_special_folder(shellcon.CSIDL_PROGRAMS) / SHORTCUT_NAME,
            _special_folder(shellcon.CSIDL_DESKTOPDIRECTORY) / SHORTCUT_NAME]


def install(log, source: Path | None = None, target: Path | None = None,
            shortcuts: list[Path] | None = None) -> Path:
    """Copy the running exe to the permanent folder and make the shortcuts. Returns the new exe."""
    source = Path(source or sys.executable)
    target = Path(target or installed_exe())
    target.parent.mkdir(parents=True, exist_ok=True)
    if source.resolve() != target.resolve():
        try:
            shutil.copy2(source, target)
        except PermissionError:
            raise RuntimeError(f"{target} is in use - close the other Premiere Autostage window first.")
        log(f"Copied the tool to {target}")
    for lnk in (shortcuts if shortcuts is not None else shortcut_places()):
        make_shortcut(lnk, target)
        log(f"Shortcut: {lnk}")
    return target
