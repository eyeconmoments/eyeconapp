"""Per-monitor-layout calibration: remembers where the Lumetri Auto button lives.

The calibration key is the sorted list of (device, rect, dpi) for every monitor.
When the monitor layout changes (new monitor, resolution change, DPI change) the key
doesn't match, and the app asks the user to recalibrate.
"""
from __future__ import annotations

import base64
import io

from . import settings


def layout_key(mons=None) -> str:
    if mons is None:
        from . import screen
        mons = screen.monitors()
    parts = sorted(f"{m.device}:{m.rect}:{m.dpi}" for m in mons)
    return "|".join(parts)


def load(mons=None) -> dict | None:
    """Return saved calibration for the current monitor layout, or None."""
    key = layout_key(mons)
    cal = settings.get("calibration") or {}
    return cal.get(key)


def save_calib(x: int, y: int, ref_img=None, mons=None):
    """Store button screen coords and an optional reference patch image."""
    key = layout_key(mons)
    b64 = None
    if ref_img is not None:
        buf = io.BytesIO()
        ref_img.save(buf, format="PNG")
        b64 = base64.b64encode(buf.getvalue()).decode()
    cal = settings.get("calibration") or {}
    cal[key] = {"x": x, "y": y, **({"ref": b64} if b64 else {})}
    settings.set_value("calibration", cal)


def clear(mons=None):
    key = layout_key(mons)
    cal = settings.get("calibration") or {}
    if key in cal:
        del cal[key]
        settings.set_value("calibration", cal)


def ref_image(calib: dict):
    """PIL image from a calibration dict."""
    from PIL import Image
    buf = io.BytesIO(base64.b64decode(calib["ref"]))
    img = Image.open(buf)
    img.load()
    return img


def template_match(haystack, needle) -> tuple[int, int] | None:
    """Return (x, y) of the best match of `needle` in `haystack` (PIL images),
    or None if the match is poor. Uses grayscale sum-of-absolute-differences.
    Both images should be small (< 300 px wide); the search is O(H*W) brute-force."""
    h = haystack.convert("L")
    n = needle.convert("L")
    hw, hh = h.size
    nw, nh = n.size
    if nw > hw or nh > hh or nw < 4 or nh < 4:
        return None

    h_pixels = list(h.getdata())
    n_pixels = list(n.getdata())
    n_sum = sum(n_pixels)
    n_mean = n_sum / len(n_pixels)

    best_score = None
    best_pos = None
    # Step by 2 for speed; refine at the best position
    step = max(1, min(2, nw // 4))
    for y0 in range(0, hh - nh, step):
        for x0 in range(0, hw - nw, step):
            sad = 0
            for dy in range(nh):
                for dx in range(nw):
                    sad += abs(h_pixels[(y0 + dy) * hw + (x0 + dx)] - n_pixels[dy * nw + dx])
            if best_score is None or sad < best_score:
                best_score = sad
                best_pos = (x0, y0)

    if best_pos is None:
        return None
    # Accept only if the score is below 25 % of a fully-different image
    max_sad = 255 * nw * nh
    if best_score > 0.25 * max_sad:
        return None
    return best_pos


_SCALES = [1.0, 0.9, 1.1, 0.85, 1.15, 0.8, 1.2]


def find_button_by_template(calib: dict, pid: int, text_h_fallback: int = 10,
                             background: bool = False):
    """Try to find the Auto button using the saved calibration data.

    If a reference patch is saved, searches for it at several scales (handles DPI/zoom
    changes). Without a patch (coords-only calibration) returns the saved position directly.
    In background mode uses PrintWindow instead of mss so the window needn't be visible.

    Returns (AutoButton, hwnd) or None.
    """
    try:
        from . import premiere_proc, screen
        from .lumetri_ui import AutoButton, Box
        calib_x, calib_y = calib["x"], calib["y"]
        windows = premiere_proc.premiere_windows([pid])

        # Coords-only (no reference patch): trust the saved position directly.
        if not calib.get("ref"):
            for w in windows[:4]:
                l, t, r, b = w.rect
                if l <= calib_x < r and t <= calib_y < b:
                    half = max(text_h_fallback * 2, 10)
                    box = Box(calib_x - half, calib_y - half, calib_x + half, calib_y + half)
                    return AutoButton(box, None, "calibration coords"), w.hwnd
            return None

        # Template search: try several scales so DPI/zoom changes don't break it.
        from PIL import Image
        needle = ref_image(calib)
        nw, nh = needle.size
        margin = 200
        for w in windows[:4]:
            if background:
                img, (ox, oy) = screen.capture_window(w.hwnd)
            else:
                img, (ox, oy) = screen.capture(w.rect), w.rect[:2]
            rx0 = max(0, calib_x - ox - margin)
            ry0 = max(0, calib_y - oy - margin)
            rx1 = min(img.width, calib_x - ox + margin + nw + 30)
            ry1 = min(img.height, calib_y - oy + margin + nh + 30)
            if rx1 <= rx0 + nw or ry1 <= ry0 + nh:
                region = img
                rx0, ry0 = 0, 0
            else:
                region = img.crop((rx0, ry0, rx1, ry1))
            for scale in _SCALES:
                n = needle if scale == 1.0 else needle.resize(
                    (max(4, round(nw * scale)), max(4, round(nh * scale))), Image.LANCZOS)
                snw, snh = n.size
                match = template_match(region, n)
                if match:
                    mx = match[0] + rx0 + ox
                    my = match[1] + ry0 + oy
                    box = Box(mx, my, mx + snw - 1, my + snh - 1)
                    label = "calibration" if scale == 1.0 else f"calibration ×{scale:.2f}"
                    return AutoButton(box, None, label), w.hwnd
    except Exception:
        pass
    return None
