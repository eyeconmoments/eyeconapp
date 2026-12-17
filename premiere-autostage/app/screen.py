"""Monitors, DPI scaling and screen capture. Everything is in physical pixels.

enable_dpi_awareness() must run before any window is created, so coordinates
from Windows, screenshots and mouse clicks all agree on every monitor,
whatever its scaling.
"""
from __future__ import annotations

import ctypes
from dataclasses import dataclass


def enable_dpi_awareness() -> str:
    try:
        # DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
        if ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4)):
            return "per-monitor v2"
    except Exception:
        pass
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)
        return "per-monitor"
    except Exception:
        pass
    try:
        ctypes.windll.user32.SetProcessDPIAware()
        return "system"
    except Exception:
        return "unaware"


@dataclass
class Monitor:
    index: int
    rect: tuple      # left, top, right, bottom
    work: tuple      # work area (without taskbar)
    dpi: int
    primary: bool
    device: str

    @property
    def scale(self) -> float:
        return self.dpi / 96.0

    def contains(self, x: int, y: int) -> bool:
        return self.rect[0] <= x < self.rect[2] and self.rect[1] <= y < self.rect[3]


def monitors() -> list[Monitor]:
    import win32api
    out = []
    for i, (hmon, _, _) in enumerate(win32api.EnumDisplayMonitors()):
        info = win32api.GetMonitorInfo(hmon)
        dpi_x, dpi_y = ctypes.c_uint(), ctypes.c_uint()
        try:
            ctypes.windll.shcore.GetDpiForMonitor(int(hmon), 0, ctypes.byref(dpi_x), ctypes.byref(dpi_y))
            dpi = dpi_x.value
        except Exception:
            dpi = 96
        out.append(Monitor(i + 1, tuple(info["Monitor"]), tuple(info["Work"]), dpi,
                           bool(info.get("Flags", 0) & 1), info.get("Device", "")))
    return out


def monitor_for(x: int, y: int, mons: list[Monitor]) -> Monitor | None:
    for m in mons:
        if m.contains(x, y):
            return m
    return None


def capture(rect: tuple):
    """Screenshot of a screen rectangle as a PIL image (works across monitors)."""
    import mss
    from PIL import Image
    left, top, right, bottom = rect
    with mss.mss() as sct:
        shot = sct.grab({"left": left, "top": top, "width": right - left, "height": bottom - top})
        return Image.frombytes("RGB", shot.size, shot.bgra, "raw", "BGRX")
