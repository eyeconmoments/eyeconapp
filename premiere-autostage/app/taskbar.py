"""The tool's taskbar button: its identity (so a pin groups with the running window),
progress shown on the button, and flashing when a job finishes.

Everything here is best-effort: if Windows refuses, the tool works as before.
All calls must be made on the tk (window) thread.
"""
from __future__ import annotations

import ctypes
import sys
from ctypes import wintypes

from . import paths

APP_ID = "Eyecon.PremiereAutostage"
NO_PROGRESS, INDETERMINATE, NORMAL, ERROR, PAUSED = 0, 1, 2, 4, 8


def set_app_id() -> bool:
    """Before any window exists: give the process its own taskbar identity."""
    try:
        return ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID(APP_ID) == 0
    except (AttributeError, OSError):
        return False


def window_handle(root) -> int:
    """The top-level window Windows shows on the taskbar for a tk root."""
    return int(root.wm_frame(), 16)


def set_relaunch(hwnd: int, exe: str) -> bool:
    """Lets 'Pin to taskbar' on the running window pin this exe, with its name and icon."""
    try:
        from win32com.propsys import propsys, pscon
        store = propsys.SHGetPropertyStoreForWindow(hwnd, propsys.IID_IPropertyStore)
        store.SetValue(pscon.PKEY_AppUserModel_ID, propsys.PROPVARIANTType(APP_ID))
        store.SetValue(pscon.PKEY_AppUserModel_RelaunchCommand, propsys.PROPVARIANTType(f'"{exe}"'))
        store.SetValue(pscon.PKEY_AppUserModel_RelaunchDisplayNameResource,
                       propsys.PROPVARIANTType("Premiere Autostage"))
        store.SetValue(pscon.PKEY_AppUserModel_RelaunchIconResource, propsys.PROPVARIANTType(f"{exe},0"))
        store.Commit()
        return True
    except Exception:
        return False


def _taskbar_list():
    import comtypes
    import comtypes.client
    from comtypes import COMMETHOD, GUID, HRESULT, IUnknown

    class ITaskbarList(IUnknown):
        _iid_ = GUID("{56FDF342-FD6D-11d0-958A-006097C9A090}")
        _methods_ = [
            COMMETHOD([], HRESULT, "HrInit"),
            COMMETHOD([], HRESULT, "AddTab", (["in"], wintypes.HWND, "hwnd")),
            COMMETHOD([], HRESULT, "DeleteTab", (["in"], wintypes.HWND, "hwnd")),
            COMMETHOD([], HRESULT, "ActivateTab", (["in"], wintypes.HWND, "hwnd")),
            COMMETHOD([], HRESULT, "SetActiveAlt", (["in"], wintypes.HWND, "hwnd")),
        ]

    class ITaskbarList2(ITaskbarList):
        _iid_ = GUID("{602D4995-B13A-429b-A66E-1935E44F4317}")
        _methods_ = [COMMETHOD([], HRESULT, "MarkFullscreenWindow",
                               (["in"], wintypes.HWND, "hwnd"), (["in"], wintypes.BOOL, "full"))]

    class ITaskbarList3(ITaskbarList2):
        _iid_ = GUID("{EA1AFB91-9E28-4B86-90E9-9E9F8A5EEFAF}")
        _methods_ = [
            COMMETHOD([], HRESULT, "SetProgressValue", (["in"], wintypes.HWND, "hwnd"),
                      (["in"], ctypes.c_ulonglong, "done"), (["in"], ctypes.c_ulonglong, "total")),
            COMMETHOD([], HRESULT, "SetProgressState", (["in"], wintypes.HWND, "hwnd"),
                      (["in"], ctypes.c_int, "flags")),
        ]

    try:
        comtypes.CoInitialize()
    except OSError:
        pass   # already initialised on this thread (other mode, e.g. by winrt/pywinauto): that's fine
    tb = comtypes.client.CreateObject(GUID("{56FDF344-FD6D-11d0-958A-006097C9A090}"), interface=ITaskbarList3)
    tb.HrInit()
    return tb


class _Flash(ctypes.Structure):
    _fields_ = [("cbSize", wintypes.UINT), ("hwnd", wintypes.HWND), ("dwFlags", wintypes.DWORD),
                ("uCount", wintypes.UINT), ("dwTimeout", wintypes.DWORD)]


class TaskbarButton:
    def __init__(self, root):
        self.hwnd = None
        self.tb = None
        self.error = None
        try:
            self.hwnd = window_handle(root)
            self.tb = _taskbar_list()
        except Exception as e:   # older Windows, no COM, not Windows at all
            self.error = f"{type(e).__name__}: {e}"
        if self.hwnd and getattr(sys, "frozen", False):
            set_relaunch(self.hwnd, sys.executable)

    @property
    def ok(self) -> bool:
        return self.tb is not None

    def progress(self, done: int, total: int, paused: bool = False):
        if not self.tb:
            return
        try:
            if total and total > 0:
                self.tb.SetProgressState(self.hwnd, PAUSED if paused else NORMAL)
                self.tb.SetProgressValue(self.hwnd, max(0, min(done, total)), total)
            else:
                self.tb.SetProgressState(self.hwnd, INDETERMINATE)
        except Exception:
            pass

    def clear(self, problem: bool = False):
        if not self.tb:
            return
        try:
            if problem:       # leave a full red bar until the next job
                self.tb.SetProgressState(self.hwnd, ERROR)
                self.tb.SetProgressValue(self.hwnd, 1, 1)
            else:
                self.tb.SetProgressState(self.hwnd, NO_PROGRESS)
        except Exception:
            pass

    def flash(self):
        """Flash the button until the window is brought to the front (if it isn't already)."""
        if not self.hwnd:
            return
        try:
            f = _Flash(ctypes.sizeof(_Flash), self.hwnd, 3 | 12, 0, 0)  # FLASHW_ALL | FLASHW_TIMERNOFG
            ctypes.windll.user32.FlashWindowEx(ctypes.byref(f))
        except (AttributeError, OSError):
            pass


def icon_file():
    return paths.resource_dir() / "assets" / "autostage.ico"
