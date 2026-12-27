"""Stage 2: click Lumetri "Auto" on one clip at a time and prove it worked.

Per clip:
  1. ExtendScript selects only this clip, parks the playhead mid-clip, adds
     Lumetri Color if missing, then resets Basic Correction to defaults.
  2. Wait until the Lumetri panel has stopped redrawing (two identical
     screenshots in a row), then find the Auto button. Search order:
       a. Calibrated position (saved per monitor layout)
       b. Cached screen position from the last successful find
       c. Full OCR scan of every Premiere window
  3. Make sure the point to click really belongs to Premiere (not covered by
     another window), then click.
  4. Read the Lumetri values back by script until they change from the reset
     defaults (or Auto's analysis data changes). No change -> retry with a
     longer wait; after 3 tries the clip is logged "check by hand".
  5. Fail-fast guards: a pre-flight on the very first clip aborts before
     the full run if the basic flow can't work. During the run, 3 clips in a
     row that fail the same way trigger a pause-and-ask.
"""
from __future__ import annotations

import time
from dataclasses import dataclass

from . import lumetri_ui, ocr, premiere_proc, screen, uiinspect
from .lumetri_ui import AutoButton, Box

WAITS = (4.0, 8.0, 15.0)   # seconds to wait for Auto's result on attempts 1, 2, 3

# After this many consecutive clips fail with the same error, raise ColourAbort.
CONSECUTIVE_FAIL_LIMIT = 3


class ColourAbort(Exception):
    """Something that will fail for every clip (panel closed, Premiere gone)."""


def _changed(reset: dict, now: dict) -> bool:
    """True when Basic Correction values moved away from the reset defaults."""
    rv, nv = reset.get("values") or {}, now.get("values") or {}
    for k, v in nv.items():
        if v is None or rv.get(k) is None:
            continue
        if abs(float(v) - float(rv[k])) > 0.01:
            return True
    return False   # Auto must change the actual values (Reset would leave them at default)


def _values_text(r: dict) -> str:
    v = r.get("values") or {}
    keys = ("Exposure", "Contrast", "Highlights", "Shadows", "Whites", "Blacks", "Temperature", "Tint", "Saturation")
    return " ".join(f"{k[:4]}={v[k]:.1f}" for k in keys if v.get(k) is not None)


class AutoClicker:
    """Finds and clicks the Auto button; remembers where it was."""

    def __init__(self, pid: int, log, background: bool = False):
        self.pid = pid
        self.log = log
        self.background = background   # click by window message, capture with PrintWindow
        self.button: AutoButton | None = None
        self.button_hwnd = None
        self.text_h = 9
        self._calib = None   # loaded once from calibration.py
        # Premiere windows open at the start (main window, floating panels). Any other
        # window that appears later is a dialog: auto-save progress, an error, etc.
        self.baseline = {w.hwnd for w in premiere_proc.premiere_windows([pid], min_size=40)}

    def wait_for_dialogs(self, timeout=90.0):
        """Don't click while Premiere shows a new window (e.g. its 5-minute auto-save)."""
        t0 = time.time()
        told = False
        while True:
            extra = [w for w in premiere_proc.premiere_windows([self.pid], min_size=40)
                     if w.hwnd not in self.baseline]
            if not extra:
                if told:
                    self.log(f"   (Premiere's window closed after {time.time() - t0:.0f} s, carrying on)")
                    time.sleep(0.5)
                return
            if not told:
                self.log(f"   (Premiere is showing '{extra[0].title or extra[0].cls}' - waiting for it to close)")
                told = True
            if time.time() - t0 > timeout:
                raise ColourAbort(f"Premiere has been showing '{extra[0].title or extra[0].cls}' for "
                                  f"{timeout:.0f} s. Deal with it in Premiere, then Start again.")
            time.sleep(0.5)

    def _region(self) -> tuple:
        """Part of the screen around the cached Auto button (the Lumetri panel's top)."""
        b, th = self.button.box, self.text_h
        return (b.left - 8 * th, b.top - 16 * th, b.right + 16 * th, b.bottom + 6 * th)

    def _grab_window(self, w):
        """(image, screen origin) of one Premiere window."""
        if not self.background:
            return screen.capture(w.rect), w.rect[:2]
        img, origin = screen.capture_window(w.hwnd)
        if screen.looks_blank(img):
            raise ColourAbort("Background mode can't see Premiere's window on this PC (the capture is blank). "
                              "Untick Background mode and Start again.")
        return img, origin

    def _grab(self, rect):
        """Image of a screen rectangle inside the window that holds the Auto button."""
        if not self.background:
            return screen.capture(rect)
        img, (ox, oy) = screen.capture_window(self.button_hwnd)
        return img.crop((rect[0] - ox, rect[1] - oy, rect[2] - ox, rect[3] - oy))

    def park_mouse(self):
        """Move the pointer off the buttons: a hovered button looks different on screen."""
        if not self.button or self.background:
            return
        import win32api
        b, th = self.button.box, self.text_h
        win32api.SetCursorPos((b.left - 6 * th, b.bottom + 3 * th))

    def wait_panel_settled(self, timeout=3.0):
        """Until two screenshots 0.15 s apart are identical (the panel has redrawn)."""
        if not self.button:
            time.sleep(0.5)
            return
        rect = self._region()
        prev = self._grab(rect).tobytes()
        t0 = time.time()
        while time.time() - t0 < timeout:
            time.sleep(0.15)
            cur = self._grab(rect).tobytes()
            if cur == prev:
                return
            prev = cur

    def _cached_still_there(self) -> bool:
        b, th = self.button.box, self.text_h
        pad = 4
        img = self._grab((b.left - pad, b.top - pad, b.right + pad + 1, b.bottom + pad + 1))
        pills = lumetri_ui.find_pills(img, th)
        return any(abs(p.left - pad) <= 2 and abs(p.w - b.w) <= 3 for p in pills)

    def _load_calibration(self):
        if self._calib is None:
            try:
                from . import calibration
                self._calib = calibration.load() or False   # False = no calibration
            except Exception:
                self._calib = False

    def _try_calibration(self) -> AutoButton | None:
        """Check the calibrated position first (fast path, no OCR)."""
        self._load_calibration()
        if not self._calib:
            return None
        try:
            from . import calibration
            result = calibration.find_button_by_template(
                self._calib, self.pid, self.text_h, background=self.background)
            if result:
                btn, hwnd = result
                self.button_hwnd = hwnd
                self.button = btn
                return btn
        except Exception:
            pass
        return None

    def find(self, force=False) -> AutoButton:
        if self.button and not force and self._cached_still_there():
            return self.button

        # 1. Try calibrated template match (skips OCR for the common case)
        cal_note = ""
        if not force:
            self._load_calibration()
            if self._calib:
                cal_result = self._try_calibration()
                if cal_result:
                    return cal_result
                cal_note = "calibration template: no match; "
            else:
                cal_note = "no calibration saved; "

        # 2. Full OCR scan of Premiere windows
        windows = premiere_proc.premiere_windows([self.pid])
        if not windows:
            raise ColourAbort("Can't see Premiere's window - is it minimised? Restore it, then Start again.")
        scan_log = []
        for w in windows[:4]:
            img, origin = self._grab_window(w)
            words = ocr.read_words(img, origin=origin)
            found = lumetri_ui.locate_auto(img, origin, words, ocr_reader=ocr.read_words)
            scan_log.append(
                f"'{w.title[:40]}' hwnd={w.hwnd}: "
                f"{len(words)} OCR word(s), locate_auto={'FOUND' if found else 'nothing'}"
            )
            if found:
                self.button_hwnd = w.hwnd
                inputs = [x for x in words if x.text.lower() == "input"]
                self.text_h = max([x.height for x in inputs] + [8])
                if not self.button or found.box != self.button.box:
                    self.log(f"   (found Auto button at {found.click_point}, via {found.anchor})")
                self.button = found
                # Update calibration with the freshly found position (saves a reference patch)
                try:
                    from . import calibration
                    cx, cy = found.click_point
                    b = found.box
                    patch = img.crop((b.left - origin[0] - 2, b.top - origin[1] - 2,
                                      b.right - origin[0] + 3, b.bottom - origin[1] + 3))
                    calibration.save_calib(cx, cy, patch)
                except Exception:
                    pass
                return found
        # Log the scan details so the user can see what was tried
        self.log(f"   (Auto button search failed: {cal_note}{len(windows)} window(s) scanned)")
        for line in scan_log:
            self.log(f"   (  {line})")
        # Diagnostic: show relevant words so we can see what Premiere is showing
        if windows:
            try:
                img_d, origin_d = self._grab_window(windows[0])
                words_d = ocr.read_words(img_d, origin=origin_d)
                keys = ("input", "lut", "basic", "lumetri", "auto", "reset",
                        "saturation", "tone", "exposure", "white")
                sample = [w for w in words_d
                          if any(k in w.line.lower() for k in keys)][:25]
                if sample:
                    self.log(f"   (  diagnostic words: {', '.join(repr(w.text) for w in sample)})")
                else:
                    self.log(f"   (  diagnostic: no lumetri-related words found in {len(words_d)} total words)")
            except Exception:
                pass
        self.button = None
        raise ColourAbort(
            "Can't find the Lumetri Auto button.\n\n"
            "Quick fix: press 'Calibrate Auto button' (in the toolbar above the log), "
            "then triple-click the Auto button in Premiere — the tool will remember its exact position.\n\n"
            "Also check: Lumetri Color panel is open (not minimised), Basic Correction is expanded, "
            "and the Auto button is visible on screen."
        )

    def _belongs_to_premiere(self, x, y) -> bool:
        import win32gui
        import win32process
        hwnd = win32gui.WindowFromPoint((x, y))
        root = win32gui.GetAncestor(hwnd, 2) if hwnd else 0  # GA_ROOT
        if not root:
            return False
        _, pid = win32process.GetWindowThreadProcessId(root)
        return pid == self.pid

    def click(self):
        import win32api
        import win32con
        self.wait_for_dialogs()
        x, y = self.button.click_point
        if self.background:
            screen.post_click(self.button_hwnd, x, y)
            return
        if not self._belongs_to_premiere(x, y):
            windows = premiere_proc.premiere_windows([self.pid])
            if windows:
                uiinspect.bring_to_front(windows[0].hwnd)
            if not self._belongs_to_premiere(x, y):
                raise ColourAbort("Another window is covering the Lumetri Auto button. Move it away and Start again.")
        win32api.SetCursorPos((x, y))
        time.sleep(0.05)
        win32api.mouse_event(win32con.MOUSEEVENTF_LEFTDOWN, 0, 0)
        time.sleep(0.05)
        win32api.mouse_event(win32con.MOUSEEVENTF_LEFTUP, 0, 0)
        time.sleep(0.05)
        self.park_mouse()


@dataclass
class ClipResult:
    ok: bool
    attempts: int
    detail: str
    elapsed: float = 0.0   # total seconds for this clip


class ConsecutiveFailTracker:
    """Raises ColourAbort if the same failure reason repeats CONSECUTIVE_FAIL_LIMIT times."""

    def __init__(self):
        self._last_detail = None
        self._count = 0

    def record_fail(self, detail: str):
        # Normalise: strip numbers so "no change after 15 s" == "no change after 8 s"
        import re
        key = re.sub(r"\d+\.?\d*", "#", detail.lower())
        if key == self._last_detail:
            self._count += 1
        else:
            self._last_detail = key
            self._count = 1
        if self._count >= CONSECUTIVE_FAIL_LIMIT:
            raise ColourAbort(
                f"{CONSECUTIVE_FAIL_LIMIT} clips in a row failed the same way: {detail!r}. "
                "Stopping now. Fix the issue (see the log), then press Start to continue "
                "or Resume to pick up where it left off."
            )

    def record_ok(self):
        self._last_detail = None
        self._count = 0


def colour_clip(bridge, clicker: AutoClicker, seq_id: str, clip: dict, js,
                fail_tracker: ConsecutiveFailTracker | None = None) -> ClipResult:
    args = f"{js(seq_id)}, {clip['track']}, {clip['index']}, {js(clip['name'])}, {clip['start']!r}"
    t_start = time.time()
    last = ""
    for attempt, wait in enumerate(WAITS, start=1):
        prep = bridge.call(f"AS.prepareColour({args})", timeout=60)
        if prep.get("addError"):
            # JSX logged the real error; surface it here
            clicker.log(f"   (Lumetri add warning: {prep['addError']})")
        reset = prep["reset"]
        clicker.park_mouse()
        clicker.wait_panel_settled()
        clicker.find(force=attempt > 1)
        clicker.click()
        t0 = time.time()
        while time.time() - t0 < wait:
            time.sleep(0.25)
            now = bridge.call(f"AS.readClipLumetri({args})", timeout=30)
            if _changed(reset, now):
                time.sleep(0.3)   # let Auto finish writing all values, then report the final ones
                final = bridge.call(f"AS.readClipLumetri({args})", timeout=30)
                extra = []
                if prep.get("added"):
                    extra.append("added Lumetri")
                if prep.get("lumetriCount", 1) > 1:
                    extra.append(f"{prep['lumetriCount']} Lumetri effects - used the first")
                if fail_tracker:
                    fail_tracker.record_ok()
                detail = _values_text(final) + (f" ({', '.join(extra)})" if extra else "")
                return ClipResult(True, attempt, detail, elapsed=time.time() - t_start)
        last = f"no change after {wait:.0f} s"
        if (prep.get("before") or {}).get("values") == reset.get("values") and not prep.get("added"):
            last += "; note: the script's reset of the values had no effect"
    detail = f"Auto made no change in {len(WAITS)} tries ({last})"
    if fail_tracker:
        fail_tracker.record_fail(detail)
    return ClipResult(False, len(WAITS), detail, elapsed=time.time() - t_start)


def preflight_colour(bridge, clicker: AutoClicker, seq_id: str, clip: dict, js, log) -> str | None:
    """Run the full colour flow on a single clip as a pre-flight check.
    Returns None on success, or a plain-English error string.
    Does NOT use the consecutive-fail tracker (it's a one-shot test)."""
    log("Pre-flight: testing colour on the first clip...")
    try:
        result = colour_clip(bridge, clicker, seq_id, clip, js, fail_tracker=None)
    except ColourAbort as e:
        return str(e)
    except Exception as e:
        return f"Pre-flight error: {type(e).__name__}: {e}"
    if result.ok:
        log(f"Pre-flight passed in {result.elapsed:.1f} s. Starting the full run.")
        return None
    return (
        f"Pre-flight failed on the first clip: {result.detail}. "
        "Fix this before starting: make sure the Lumetri Color panel is open with "
        "Basic Correction expanded, Premiere is not minimised, and the Auto button is visible."
    )
