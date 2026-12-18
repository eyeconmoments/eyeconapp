"""Finding the running Premiere Pro process and its windows."""
from __future__ import annotations

from dataclasses import dataclass

import psutil

EXE_NAME = "adobe premiere pro.exe"


@dataclass
class PremiereProcess:
    pid: int
    exe: str
    version: str | None


def file_version(path: str) -> str | None:
    try:
        import win32api
        info = win32api.GetFileVersionInfo(path, "\\")
        ms, ls = info["FileVersionMS"], info["FileVersionLS"]
        return f"{ms >> 16}.{ms & 0xFFFF}.{ls >> 16}.{ls & 0xFFFF}"
    except Exception:
        return None


def find_premiere() -> list[PremiereProcess]:
    found = []
    for p in psutil.process_iter(["name", "exe", "pid"]):
        if (p.info.get("name") or "").lower() == EXE_NAME:
            exe = p.info.get("exe") or ""
            found.append(PremiereProcess(p.info["pid"], exe, file_version(exe) if exe else None))
    return found


@dataclass
class TopWindow:
    hwnd: int
    title: str
    cls: str
    rect: tuple  # left, top, right, bottom in physical pixels

    @property
    def size(self):
        return self.rect[2] - self.rect[0], self.rect[3] - self.rect[1]


def window_rect(hwnd: int) -> tuple:
    """Visible frame (no drop shadow), physical pixels."""
    import ctypes
    from ctypes import wintypes
    r = wintypes.RECT()
    DWMWA_EXTENDED_FRAME_BOUNDS = 9
    if ctypes.windll.dwmapi.DwmGetWindowAttribute(
            wintypes.HWND(hwnd), DWMWA_EXTENDED_FRAME_BOUNDS, ctypes.byref(r), ctypes.sizeof(r)) == 0:
        return r.left, r.top, r.right, r.bottom
    import win32gui
    return win32gui.GetWindowRect(hwnd)


def premiere_windows(pids: list[int], min_size: int = 150) -> list[TopWindow]:
    """Visible top-level windows of Premiere (main window and floating panels)."""
    import win32gui
    import win32process
    out = []

    def cb(hwnd, _):
        if not win32gui.IsWindowVisible(hwnd) or win32gui.IsIconic(hwnd):
            return True
        _, pid = win32process.GetWindowThreadProcessId(hwnd)
        if pid not in pids:
            return True
        rect = window_rect(hwnd)
        if rect[2] - rect[0] < min_size or rect[3] - rect[1] < min_size:
            return True
        out.append(TopWindow(hwnd, win32gui.GetWindowText(hwnd), win32gui.GetClassName(hwnd), rect))
        return True

    win32gui.EnumWindows(cb, None)
    # Biggest first: that's the main window.
    out.sort(key=lambda w: w.size[0] * w.size[1], reverse=True)
    return out


def cpu_percent(pid: int, interval: float = 0.5) -> float | None:
    """Premiere's CPU use as % of the whole machine (0-100)."""
    try:
        return psutil.Process(pid).cpu_percent(interval=interval) / (psutil.cpu_count() or 1)
    except psutil.Error:
        return None


def is_hung(pid: int) -> bool:
    """True if Premiere's main window is 'Not Responding' (frozen or crashing)."""
    try:
        import ctypes
        wins = premiere_windows([pid])
        return bool(wins) and bool(ctypes.windll.user32.IsHungAppWindow(wins[0].hwnd))
    except Exception:
        return False


def why_no_answer(bridge) -> str:
    """Explain a Premiere that didn't answer: crashed, frozen, panel closed, or just busy."""
    procs = find_premiere()
    if not procs:
        return ("Premiere has closed (crashed?). Reopen your project, open Window > Extensions (Legacy on newer Premiere) > "
                "Autostage Bridge, wait for 'Ready', then press 'Resume where it stopped'.")
    if is_hung(procs[0].pid):
        return ("Premiere is 'Not Responding' (frozen or crashed). If it doesn't recover in a minute, "
                "close it, reopen your project, open Window > Extensions (Legacy on newer Premiere) > Autostage Bridge, wait for "
                "'Ready', then press 'Resume where it stopped'.")
    try:
        bridge.hello()
    except Exception:
        return ("The Autostage Bridge panel isn't running. In Premiere open Window > Extensions (Legacy on newer Premiere) > "
                "Autostage Bridge and wait for 'Ready'. (Dock it in your workspace so it opens every time.)")
    return ("Premiere is busy and didn't answer (a dialog open, saving, rendering or loading?). "
            "Close any dialog in Premiere. If it keeps happening, close and reopen the Autostage Bridge panel.")
