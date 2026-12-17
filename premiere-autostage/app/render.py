"""Stage 4: mark In at the start and Out at the end, then Sequence > Render In to Out.

The In/Out points are set by script and read back. The menu command is sent
through Premiere's menu bar, which (unlike its panels) Windows can see, so no
mouse clicks are needed. Completion: Premiere shows a rendering progress window
while it renders; we wait for it to appear and then to close.
"""
from __future__ import annotations

import time

from . import premiere_proc

MENU_PATH = "Sequence->Render In to Out"


class RenderError(Exception):
    pass


def invoke_menu(pid: int, hwnd: int, log) -> str:
    errors = []
    try:
        from pywinauto import Application
        app = Application(backend="win32").connect(process=pid)
        app.window(handle=hwnd).menu_select(MENU_PATH)
        return "menu (win32)"
    except Exception as e:
        errors.append(f"win32: {type(e).__name__}: {e}")
    try:
        from pywinauto import Application
        from . import uiinspect
        uiinspect.bring_to_front(hwnd)
        app = Application(backend="uia").connect(process=pid)
        app.window(handle=hwnd).menu_select(MENU_PATH)
        return "menu (UI Automation)"
    except Exception as e:
        errors.append(f"uia: {type(e).__name__}: {e}")
    raise RenderError("Couldn't open Sequence > Render In to Out from the menu (" + "; ".join(errors) + ")")


def render_in_to_out(bridge, seq_id: str, js, log, stop) -> float:
    """Returns seconds spent rendering. Raises RenderError."""
    marks = bridge.call(f"AS.markWholeSequence({js(seq_id)})", timeout=60)
    log(f"   In point {marks.get('inSeconds')} s, Out point {marks.get('outSeconds')} s "
        f"(sequence ends at {marks.get('endSeconds'):.2f} s)")
    if not marks.get("ok"):
        raise RenderError("Couldn't set In/Out to the whole sequence.")
    procs = premiere_proc.find_premiere()
    if not procs:
        raise RenderError("Premiere isn't running.")
    pid = procs[0].pid
    wins = premiere_proc.premiere_windows([pid])
    if not wins:
        raise RenderError("Can't see Premiere's window - is it minimised?")
    baseline = {w.hwnd for w in premiere_proc.premiere_windows([pid], min_size=40)}
    how = invoke_menu(pid, wins[0].hwnd, log)
    log(f"   Render In to Out started via {how}")

    def extra():
        return [w for w in premiere_proc.premiere_windows([pid], min_size=40) if w.hwnd not in baseline]

    t0 = time.time()
    while time.time() - t0 < 30 and not extra():   # wait for the rendering window to appear
        time.sleep(0.5)
    if not extra():
        log("   No rendering window appeared - Premiere had nothing left to render (already rendered).")
        return time.time() - t0
    title = extra()[0].title or extra()[0].cls
    log(f"   Rendering ('{title}')... this can take a while. Premiere shows the progress.")
    last_note = time.time()
    while extra():
        if stop.is_set():
            log("   Stop pressed: no longer waiting. Cancel the render in Premiere if you want to stop it.")
            return time.time() - t0
        if time.time() - last_note > 300:
            log(f"   still rendering ({(time.time() - t0) / 60:.0f} min so far)")
            last_note = time.time()
        time.sleep(2)
    return time.time() - t0
