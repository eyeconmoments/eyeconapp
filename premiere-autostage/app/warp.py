"""Stage 3: Warp Stabilizer on nested sequences, strictly one at a time.

How "finished" is detected (Premiere has no scripting event for it).

Main signal (measured on Premiere 23.2): Warp's AnalysisStatusCounter, readable by
script, goes 0 -> 104 (analysing, step 1 of 2) -> 305 (stabilising, step 2 of 2)
-> 408 (finished). A nest is done when the counter reads 408 twice in a row, the
last screen check showed no "Analyzing/Stabilizing" text, and Premiere's CPU has
been back near its pre-Warp level for 2 seconds.

Fallback, if the counter never reaches 408 (e.g. another Premiere version): done
only when ALL of these hold at the same time:
  1. no Warp status text ("Analyzing in background", "Stabilizing", "step x of 2")
     is visible in any Premiere window, for the last 3 checks in a row;
  2. Premiere's CPU use is back near what it was before Warp was added
     (baseline + 10 points), for 5 seconds in a row;
  3. Warp's own AnalysisStatusCounter value (readable by script) hasn't changed
     for 5 seconds;
and at least 8 seconds have passed since applying. Waiting a little too long is
harmless; starting the next nest while one is still analysing is what crashes
Premiere. If it isn't done within 3x the clip's length (minimum 5 minutes), the
Warp is removed and the nest is logged.

An error banner ("requires clip dimensions to match", "failed") fails the nest at once.
"""
from __future__ import annotations

import re
import time
from collections import deque
from dataclasses import dataclass

from . import ocr, premiere_proc, screen

STATUS_RE = re.compile(r"analy[sz]ing|stabili[sz]ing|step\s*\d\s*of\s*\d", re.I)
ERROR_RE = re.compile(r"dimensions to match|stabili[sz]ation failed|analysis failed|unable to stabili", re.I)
MIN_SECONDS = 15         # (was 8) must be quiet this long before declaring done via fallback
CPU_MARGIN = 10.0        # percentage points above the pre-Warp baseline that still counts as idle
QUIET_SAMPLES = 5        # ~1 s each
WARP_POSITION = 0        # Method: Position
DONE_COUNTER = 408       # AnalysisStatusCounter when analysis + stabilising are finished
PROGRESS_INTERVAL = 30   # log "still waiting" every this many seconds even without trace


@dataclass
class WarpResult:
    ok: bool
    seconds: float
    detail: str


class StatusReader:
    """Reads Warp's status text off Premiere's windows (screen, or PrintWindow in background mode)."""

    def __init__(self, pid: int, background: bool):
        self.pid = pid
        self.background = background

    def read(self) -> tuple[list[str], list[str]]:
        status, errors = [], []
        for w in premiere_proc.premiere_windows([self.pid])[:4]:
            try:
                if self.background:
                    img, origin = screen.capture_window(w.hwnd)
                else:
                    img, origin = screen.capture(w.rect), w.rect[:2]
                for x in ocr.read_words(img, origin=origin):
                    if ERROR_RE.search(x.line) and x.line not in errors:
                        errors.append(x.line)
                    elif STATUS_RE.search(x.line) and x.line not in status:
                        status.append(x.line)
            except Exception as e:
                status.append(f"<screen read error {e}>")
        return status, errors


def stabilise_nest(bridge, args: str, clip: dict, pid: int, reader: StatusReader, log,
                   trace: bool, progress_fn=None) -> WarpResult:
    """args: the JS argument list identifying the clip (seq id, track, index, name, start)."""
    removed = bridge.call(f"AS.removeWarp({args})", timeout=60)
    if removed.get("before"):
        if removed.get("after"):
            log(f"      could not remove the existing Warp ({removed.get('before')} found). "
                f"QE methods: {removed.get('qeItemMethods')} / {removed.get('qeComponentMethods')}")
            return WarpResult(False, 0, "already had Warp Stabilizer that the tool couldn't remove")
        log(f"      removed existing Warp Stabilizer ({', '.join(removed.get('how') or [])})")

    baseline_samples = [premiere_proc.cpu_percent(pid, 0.5) or 0 for _ in range(3)]
    baseline = sum(baseline_samples) / len(baseline_samples)

    applied = bridge.call(f"AS.applyWarp({args})", timeout=60)
    method = applied.get("Method")
    if method not in (0, 0.0, "0"):
        log(f"      WARNING: Method reads back as {method!r}, expected 0 (Position)")
    timeout = max(300.0, 3.0 * (clip["end"] - clip["start"]))
    t0 = time.time()
    counters: deque = deque(maxlen=QUIET_SAMPLES)
    cpus: deque = deque(maxlen=QUIET_SAMPLES)
    texts: deque = deque(maxlen=3)
    seen_status = False
    last_line = ""
    last_progress_log = t0
    tick = 0
    while True:
        tick += 1
        elapsed = time.time() - t0
        state = bridge.call(f"AS.warpState({args})", timeout=30)
        if not state.get("present"):
            return WarpResult(False, elapsed, "Warp Stabilizer disappeared from the clip")
        counters.append(state.get("AnalysisStatusCounter"))
        cpu = premiere_proc.cpu_percent(pid, 0.4)
        cpus.append(cpu if cpu is not None else 100.0)
        if tick % 2 == 1:   # screen check every ~2 s (OCR is the slow part)
            status, errors = reader.read()
            if errors:
                return WarpResult(False, elapsed, f"Premiere reported: {errors[0][:80]}")
            texts.append(bool(status))
            seen_status = seen_status or bool(status)
        else:
            status = None

        counter_still = len(counters) == QUIET_SAMPLES and len(set(map(str, counters))) == 1
        cpu_idle = len(cpus) == QUIET_SAMPLES and max(cpus) <= baseline + CPU_MARGIN
        text_gone = len(texts) == 3 and not any(texts)
        counter_val = num(counters[-1]) if counters else None
        counter_at_done = counter_val is not None and abs(counter_val - DONE_COUNTER) < 1

        if trace:
            line = (f"      {elapsed:6.1f}s  counter={state.get('AnalysisStatusCounter')} "
                    f"result={state.get('Result')}  cpu={cpus[-1]:.0f}% (idle<= {baseline + CPU_MARGIN:.0f})  "
                    f"text={'-' if status is None else ('; '.join(status)[:60] or 'none')}")
            if line != last_line:
                log(line)
                last_line = line
        elif time.time() - last_progress_log >= PROGRESS_INTERVAL:
            log(f"      {elapsed:6.1f}s  counter={state.get('AnalysisStatusCounter')}  "
                f"cpu={cpus[-1]:.0f}%  {'analyzing...' if status else 'waiting...'}")
            last_progress_log = time.time()

        if progress_fn:
            status_str = ("; ".join(status)[:40] if status else
                          ("counter=done" if counter_at_done else f"counter={state.get('AnalysisStatusCounter')}"))
            progress_fn(f"[{elapsed:.0f}s  {status_str}]")

        at_done = (len(counters) >= 2 and all(str(v) in (str(DONE_COUNTER), f"{DONE_COUNTER}.0")
                                                  for v in list(counters)[-2:]))
        cpu_settled = len(cpus) >= 2 and max(list(cpus)[-2:]) <= baseline + CPU_MARGIN
        if at_done and cpu_settled and texts and not texts[-1] and elapsed >= 8:
            return WarpResult(True, elapsed, f"counter={DONE_COUNTER}")
        # Fallback: only declare done if counter is at the done value OR we actually saw analysis text.
        # This prevents false completion when the counter never moved from 0.
        if elapsed >= MIN_SECONDS and counter_still and cpu_idle and text_gone and (counter_at_done or seen_status):
            note = "" if seen_status else " (counter at done value, text never appeared)"
            return WarpResult(True, elapsed, f"counter={counters[-1]}{note}")
        if elapsed > timeout:
            return WarpResult(False, elapsed, f"not finished after {timeout / 60:.0f} min")
        time.sleep(max(0.0, 1.0 - (time.time() - t0 - elapsed)))


def clean_up_failed(bridge, args: str, log):
    try:
        r = bridge.call(f"AS.removeWarp({args})", timeout=60)
        if r.get("after"):
            log("      could not remove the failed Warp - please delete it by hand")
        else:
            log("      removed the failed Warp Stabilizer, clip is clean")
    except Exception as e:
        log(f"      could not remove the failed Warp ({e}) - please delete it by hand")


def num(v):
    """A Warp property value as a number (it can arrive as 408, 408.0 or "408"), or None."""
    try:
        return float(v)
    except (TypeError, ValueError):
        return None
