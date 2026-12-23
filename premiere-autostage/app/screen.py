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


def monitor_layout_summary() -> list[dict]:
    """Human-readable list of monitors (for debug reports and logging)."""
    return [{"index": m.index, "device": m.device,
             "rect": m.rect, "dpi": m.dpi, "scale": m.scale,
             "primary": m.primary} for m in monitors()]


def capture(rect: tuple):
    """Screenshot of a screen rectangle as a PIL image (works across monitors).

    With per-monitor DPI awareness (enabled in main.py), all coordinates are
    in physical pixels, so mss receives and returns the correct dimensions.
    Falls back to PIL ImageGrab if mss raises an unexpected error."""
    import mss
    from PIL import Image
    left, top, right, bottom = rect
    width, height = right - left, bottom - top
    if width <= 0 or height <= 0:
        return Image.new("RGB", (1, 1))
    try:
        with mss.mss() as sct:
            shot = sct.grab({"left": left, "top": top, "width": width, "height": height})
            return Image.frombytes("RGB", shot.size, shot.bgra, "raw", "BGRX")
    except Exception:
        # Fall back: PIL ImageGrab works on the whole virtual screen
        from PIL import ImageGrab
        full = ImageGrab.grab(bbox=(left, top, right, bottom), all_screens=True)
        return full.convert("RGB")


def window_origin(hwnd: int) -> tuple:
    import win32gui
    l, t, r, b = win32gui.GetWindowRect(hwnd)
    return l, t, r, b


def capture_window(hwnd: int):
    """Picture of a window even when other windows cover it (not when minimised).
    Returns (PIL image, screen origin of the image). Uses PrintWindow with
    PW_RENDERFULLCONTENT so GPU-drawn content is included."""
    import win32gui
    import win32ui
    from PIL import Image
    l, t, r, b = window_origin(hwnd)
    w, h = r - l, b - t
    hdc = win32gui.GetWindowDC(hwnd)
    src = win32ui.CreateDCFromHandle(hdc)
    mem = src.CreateCompatibleDC()
    bmp = win32ui.CreateBitmap()
    try:
        bmp.CreateCompatibleBitmap(src, w, h)
        mem.SelectObject(bmp)
        ok = ctypes.windll.user32.PrintWindow(hwnd, mem.GetSafeHdc(), 2)  # PW_RENDERFULLCONTENT
        if not ok:
            raise OSError("PrintWindow failed")
        img = Image.frombuffer("RGB", (w, h), bmp.GetBitmapBits(True), "raw", "BGRX", 0, 1)
    finally:
        win32gui.DeleteObject(bmp.GetHandle())
        mem.DeleteDC()
        src.DeleteDC()
        win32gui.ReleaseDC(hwnd, hdc)
    return img, (l, t)


def looks_blank(img) -> bool:
    """PrintWindow gives an all-black/flat picture when a window can't be captured this way."""
    small = img.convert("L").resize((64, 36))
    lo, hi = small.getextrema()
    return hi - lo < 12


def post_click(top_hwnd: int, x: int, y: int) -> int:
    """Click at screen point (x, y) inside a window by sending it mouse messages,
    without moving the real mouse. Returns the child window that got the click."""
    import win32api
    import win32con
    import win32gui
    target = top_hwnd
    while True:  # deepest visible child under the point
        cx, cy = win32gui.ScreenToClient(target, (x, y))
        child = win32gui.ChildWindowFromPointEx(target, (cx, cy), 1 | 2 | 4)  # skip invisible/disabled/transparent
        if not child or child == target:
            break
        target = child
    cx, cy = win32gui.ScreenToClient(target, (x, y))
    lparam = win32api.MAKELONG(cx & 0xFFFF, cy & 0xFFFF)
    win32gui.PostMessage(target, win32con.WM_MOUSEMOVE, 0, lparam)
    win32gui.PostMessage(target, win32con.WM_LBUTTONDOWN, win32con.MK_LBUTTON, lparam)
    win32gui.PostMessage(target, win32con.WM_LBUTTONUP, 0, lparam)
    return target
