"""Looks at what Windows accessibility (UI Automation / Win32) can see inside Premiere.

If the Lumetri "Auto" button shows up here, pywinauto can click it directly,
which is the most reliable option. If it doesn't, we fall back to OCR.
"""
from __future__ import annotations

import time

KEYWORDS = ("auto", "lumetri", "basic correction", "effect controls", "warp", "analyz",
            "analys", "stabiliz", "stabilis", "reset")


def _interesting(text: str) -> bool:
    t = (text or "").lower()
    return any(k in t for k in KEYWORDS)


def walk_uia(hwnd: int, max_elements: int = 4000, max_seconds: float = 45.0) -> dict:
    """Breadth-first walk of the UI Automation tree, with limits so it can't hang."""
    try:
        import pythoncom
        pythoncom.CoInitialize()
    except Exception:
        pass
    from pywinauto.uia_element_info import UIAElementInfo

    root = UIAElementInfo(hwnd)
    stats = {"elements": 0, "max_depth": 0, "types": {}, "matches": [], "stopped": None, "sample": []}
    queue = [(root, 0)]
    t0 = time.time()
    while queue:
        if stats["elements"] >= max_elements:
            stats["stopped"] = f"element limit {max_elements}"
            break
        if time.time() - t0 > max_seconds:
            stats["stopped"] = f"time limit {max_seconds:.0f}s"
            break
        el, depth = queue.pop(0)
        stats["elements"] += 1
        stats["max_depth"] = max(stats["max_depth"], depth)
        try:
            ctype = el.control_type or "?"
            name = el.name or ""
            cls = el.class_name or ""
            r = el.rectangle
            rect = (r.left, r.top, r.right, r.bottom)
        except Exception as e:
            ctype, name, cls, rect = "?", f"<error {e}>", "", None
        stats["types"][ctype] = stats["types"].get(ctype, 0) + 1
        entry = {"depth": depth, "type": ctype, "name": name[:80], "class": cls[:60], "rect": rect}
        if len(stats["sample"]) < 60:
            stats["sample"].append(entry)
        if _interesting(name) or _interesting(cls):
            stats["matches"].append(entry)
        try:
            for ch in el.children():
                queue.append((ch, depth + 1))
        except Exception:
            pass
    stats["seconds"] = round(time.time() - t0, 1)
    return stats


def walk_win32(hwnd: int, max_children: int = 5000) -> dict:
    import win32gui
    stats = {"children": 0, "classes": {}, "matches": []}

    def cb(child, _):
        if stats["children"] >= max_children:
            return False
        stats["children"] += 1
        cls = win32gui.GetClassName(child)
        text = win32gui.GetWindowText(child)
        stats["classes"][cls] = stats["classes"].get(cls, 0) + 1
        if _interesting(text) or _interesting(cls):
            stats["matches"].append({"class": cls, "text": text[:80],
                                     "rect": win32gui.GetWindowRect(child),
                                     "visible": bool(win32gui.IsWindowVisible(child))})
        return True

    try:
        win32gui.EnumChildWindows(hwnd, cb, None)
    except Exception:
        pass  # EnumChildWindows raises when the callback stops early
    return stats


def bring_to_front(hwnd: int) -> bool:
    try:
        from pywinauto import Application
        app = Application(backend="win32").connect(handle=hwnd)
        app.window(handle=hwnd).set_focus()
        time.sleep(0.3)  # let Windows repaint before a screenshot
        return True
    except Exception:
        try:
            import win32gui
            win32gui.SetForegroundWindow(hwnd)
            return True
        except Exception:
            return False
