"""The automation job, step by step. Runs in a worker thread; talks to the GUI
only through the `log` and `progress` callbacks.

Built so far: start-up check, Stage 1 (make the new stage), Stage 2 (colour).
"""
from __future__ import annotations

import threading
import time
from dataclasses import dataclass, field

from . import premiere_proc, stages
from .bridge import Bridge, BridgeError, JsxError


class PreflightError(Exception):
    """Something the user has to fix before a run (shown as a warning)."""


@dataclass
class ProjectInfo:
    path: str
    name: str
    sequences: list
    active_id: str | None
    premiere_version: str


def preflight(bridge: Bridge) -> ProjectInfo:
    """Premiere 2023 open, bridge panel answering, a saved project loaded."""
    procs = premiere_proc.find_premiere()
    if not procs:
        raise PreflightError("Premiere Pro isn't running. Open Premiere Pro 2023 with your project.")
    if len(procs) > 1:
        raise PreflightError("More than one copy of Premiere Pro is open. Close the extra one.")
    version = procs[0].version or "?"
    major = int(version.split(".")[0]) if version.split(".")[0].isdigit() else 0
    if major and major < 23:
        raise PreflightError(f"This is Premiere Pro {version}. The tool needs Premiere Pro 2023 (23.x) or newer.")
    try:
        state = bridge.call("AS.projectState()", timeout=30)
    except BridgeError as e:
        raise PreflightError(str(e))
    if not state.get("path"):
        raise PreflightError("No project is open in Premiere. Open your project (and save it at least once).")
    return ProjectInfo(state["path"], state.get("name") or "", state.get("sequences") or [],
                       state.get("activeId"), version)


@dataclass
class StageChoice:
    name: str
    number: int
    seq_id: str
    suggested: str      # N+1 name

    @property
    def label(self):
        return self.name


def stage_choices(sequences: list[dict]) -> list[StageChoice]:
    """Every sequence with "Stage <number>" in its name, highest stage first."""
    out = []
    for s in sequences:
        st = stages.parse(s.get("name") or "")
        if st:
            out.append(StageChoice(st.name, st.number, s["id"], stages.next_name(st)))
    out.sort(key=lambda c: (-c.number, c.name.lower()))
    return out


def name_problem(new_name: str, sequences: list[dict]) -> str | None:
    if not new_name.strip():
        return "The new name is empty."
    if new_name != new_name.strip():
        return "The new name starts or ends with a space."
    if any((s.get("name") or "").strip().lower() == new_name.strip().lower() for s in sequences):
        return f"A sequence called '{new_name}' already exists."
    return None


@dataclass
class Summary:
    new_sequence: str | None = None
    coloured: int = 0
    colour_failed: list = field(default_factory=list)   # (clip, timecode, reason)
    stabilised: int = 0
    warp_failed: list = field(default_factory=list)
    saved: bool = False
    rendered: str | None = None   # None = not asked; otherwise what happened
    stopped: bool = False
    errors: list = field(default_factory=list)


class Job:
    def __init__(self, bridge: Bridge, log, progress, stop: threading.Event,
                 source: StageChoice, new_name: str, do_colour: bool, do_warp: bool,
                 max_clips: int = 0, pause: threading.Event | None = None, background: bool = False,
                 continue_from: dict | None = None, do_render: bool = False):
        self.bridge = bridge
        self.log = log
        self.progress = progress  # progress(step_text, done, total)
        self.stop = stop
        self.source = source
        self.new_name = new_name
        self.do_colour = do_colour
        self.do_warp = do_warp
        self.max_clips = max_clips   # testing: only the first N clips (0 = all)
        self.pause = pause or threading.Event()
        self.background = background
        # {"id", "name", "playhead"}: work on the open sequence from the playhead, no new stage
        self.continue_from = continue_from
        self.do_render = do_render
        self.summary = Summary()
        self.since_save = 0

    # -- steps -----------------------------------------------------------
    def make_stage(self) -> bool:
        self.progress("1. Making the new stage", 0, 1)
        self.log(f"Duplicating '{self.source.name}' as '{self.new_name}'...")
        r = self.bridge.call(f"AS.makeStage({_js(self.source.seq_id)}, {_js(self.new_name)})", timeout=600)
        for step in r.get("steps", []):
            self.log(f"   {step}")
        if r.get("binWarning"):
            self.log(f"   WARNING: {r['binWarning']}")
        self.log(f"   bin: {r.get('binPath')} (original's bin: {r.get('sourceBinPath')})")
        problems = []
        if r.get("newName") != self.new_name:
            problems.append(f"name is '{r.get('newName')}'")
        if r.get("newClips") != r.get("sourceClips"):
            problems.append(f"copy has {r.get('newClips')} video clips, original has {r.get('sourceClips')}")
        if not r.get("isActive"):
            problems.append("the new sequence didn't open in the timeline")
        if r.get("binPath") != r.get("sourceBinPath"):
            problems.append("the copy isn't in the same bin as the original")
        if problems:
            for p in problems:
                self.log(f"   PROBLEM: {p}")
            self.summary.errors.extend(problems)
        else:
            self.log(f"   OK: '{self.new_name}' created with {r.get('newClips')} video clips, same bin, "
                     "and open in the timeline. The original is untouched.")
        self.summary.new_sequence = r.get("newName")
        self.new_seq_id = r.get("newId")
        self.progress("1. Making the new stage", 1, 1)
        return not problems

    def list_clips(self):
        from . import classify
        from .diagnostics import timecode
        r = self.bridge.call(f"AS.listClips({_js(self.new_seq_id)})", timeout=900)
        fps, zero = r.get("fps"), r.get("zeroPoint") or 0
        clips = sorted(r.get("clips") or [], key=lambda c: (c["start"], c["track"]))
        if self.continue_from:
            ph = float(self.continue_from.get("playhead") or 0)
            before = len(clips)
            clips = [c for c in clips if c["end"] > ph + 1e-6]   # the clip under the playhead and after
            self.log(f"Starting from the playhead ({timecode(ph - zero, fps)}): "
                     f"{len(clips)} of {before} clips are at or after it.")
        for c in clips:
            c["action"], c["reason"] = classify.classify(c)
            c["tc"] = timecode(c["start"] - zero, fps)
        return clips

    def colour(self, clips):
        from . import classify, uiinspect
        from .colour import AutoClicker, ColourAbort, colour_clip
        targets = [c for c in clips if c["action"] in (classify.COLOUR, classify.COLOUR_WARP)]
        for c in clips:
            if c["action"] == classify.SKIP:
                self.log(f"   skip  V{c['track']} {c['tc']}  {c['name']}  ({c['reason']})")
        if self.max_clips:
            targets = targets[:self.max_clips]
            self.log(f"TEST MODE: colouring only the first {len(targets)} clips.")
        total = len(targets)
        self.log(f"Colour: {total} clips to Auto, in timeline order. Please don't touch the mouse.")
        pid = premiere_proc.find_premiere()[0].pid
        clicker = AutoClicker(pid, self.log, background=self.background)
        if self.background:
            self.log("Background mode: clicking without moving the mouse (experimental).")
        windows = premiere_proc.premiere_windows([pid])
        if windows and not self.background:
            uiinspect.bring_to_front(windows[0].hwnd)
        bg_fails = 0
        for n, c in enumerate(targets, start=1):
            self.wait_if_paused("2. Colour", n - 1, total)
            if self.stop.is_set():
                self.summary.stopped = True
                self.log("Stopped by you.")
                break
            self.progress("2. Colour", n - 1, total, f"{c['tc']}  {c['name'][:50]}")
            t0 = time.time()
            try:
                res = colour_clip(self.bridge, clicker, self.new_seq_id, c, _js)
            except ColourAbort as e:
                self.log(f"   STOPPED at {c['tc']} {c['name']}: {e}")
                self.summary.errors.append(str(e))
                break
            except JsxError as e:
                self.summary.colour_failed.append((c["name"], c["tc"], str(e)))
                self.log(f"   FAIL  V{c['track']} {c['tc']}  {c['name']}: {e}")
                continue
            if self.background and n <= 3:
                bg_fails = bg_fails + 1 if not res.ok else -99
                if bg_fails >= 2:
                    msg = ("Background mode doesn't seem to work on this PC (Auto clicks had no effect). "
                           "Untick Background mode and Start again.")
                    self.log(f"   STOPPED: {msg}")
                    self.summary.colour_failed.append((c["name"], c["tc"], res.detail))
                    self.summary.errors.append(msg)
                    break
            if res.ok:
                self.summary.coloured += 1
                tries = f", try {res.attempts}" if res.attempts > 1 else ""
                self.log(f"   ok    V{c['track']} {c['tc']}  {c['name']}  [{time.time()-t0:.1f}s{tries}] {res.detail}")
            else:
                self.summary.colour_failed.append((c["name"], c["tc"], res.detail))
                self.log(f"   CHECK V{c['track']} {c['tc']}  {c['name']}: {res.detail}")
            self.since_save += 1
            if self.since_save >= 10:
                self.save(f"after {n} clips")
        self.progress("2. Colour", min(n, total) if targets else 0, total)

    def warp(self, clips):
        from . import classify, uiinspect
        from .warp import StatusReader, clean_up_failed, stabilise_nest
        nests = [c for c in clips if c["action"] == classify.COLOUR_WARP]
        if self.max_clips:
            nests = nests[:self.max_clips]
            self.log(f"TEST MODE: stabilising only the first {len(nests)} nests.")
        total = len(nests)
        self.log(f"Warp Stabilizer: {total} nests, one at a time (Method: Position).")
        if not total:
            return
        pid = premiere_proc.find_premiere()[0].pid
        windows = premiere_proc.premiere_windows([pid])
        if windows and not self.background:
            uiinspect.bring_to_front(windows[0].hwnd)
        reader = StatusReader(pid, self.background)
        n = 0
        for n, c in enumerate(nests, start=1):
            self.wait_if_paused("3. Warp", n - 1, total)
            if self.stop.is_set():
                self.summary.stopped = True
                self.log("Stopped by you.")
                break
            self.progress("3. Warp", n - 1, total, f"{c['tc']}  {c['name'][:50]}")
            args = (f"{_js(self.new_seq_id)}, {c['track']}, {c['index']}, {_js(c['name'])}, {c['start']!r}")
            self.log(f"   warp  V{c['track']} {c['tc']}  {c['name']}  ({c['end'] - c['start']:.1f}s long)")
            try:
                res = stabilise_nest(self.bridge, args, c, pid, reader, self.log, trace=n <= 1)
            except JsxError as e:
                res = None
                self.summary.warp_failed.append((c["name"], c["tc"], str(e)))
                self.log(f"   FAIL  {c['name']}: {e}")
                clean_up_failed(self.bridge, args, self.log)
            if res is not None:
                if res.ok:
                    self.summary.stabilised += 1
                    self.log(f"   ok    {c['name']}  stabilised in {res.seconds:.0f}s  {res.detail}")
                else:
                    self.summary.warp_failed.append((c["name"], c["tc"], res.detail))
                    self.log(f"   FAIL  {c['name']}: {res.detail}")
                    clean_up_failed(self.bridge, args, self.log)
            self.since_save += 1
            if self.since_save >= 10:
                self.save(f"after {n} nests")
        self.progress("3. Warp", n if not self.stop.is_set() else n - 1, total)

    def render(self):
        from .render import RenderError, render_in_to_out
        self.progress("4. Render In to Out", 0, 1, "rendering the whole sequence")
        self.log("Render: marking In at the start and Out at the end, then Sequence > Render In to Out...")
        try:
            secs = render_in_to_out(self.bridge, self.new_seq_id, _js, self.log, self.stop)
        except RenderError as e:
            self.summary.rendered = f"FAILED: {e}"
            self.summary.errors.append(f"Render: {e}")
            self.log(f"   FAIL  render: {e}")
            return
        if self.stop.is_set():
            self.summary.rendered = "started, but you pressed Stop before it finished"
        else:
            self.summary.rendered = f"done in {secs / 60:.1f} min"
            self.log(f"   ok    render finished in {secs / 60:.1f} min")
        self.progress("4. Render In to Out", 1, 1)
        self.save("after render")

    def wait_if_paused(self, step: str, done: int, total: int):
        """Called between clips. Returns when resumed (or Stop is pressed)."""
        if not self.pause.is_set():
            return
        self.log(f"Paused after {done} of {total}. You can use the mouse. Press Resume to carry on.")
        self.progress(step, done, total, "paused")
        while self.pause.is_set() and not self.stop.is_set():
            time.sleep(0.2)
        if not self.stop.is_set():
            self.log("Resumed.")

    def save(self, why: str):
        t0 = time.time()
        r = self.bridge.call("AS.saveProject()", timeout=600)
        self.summary.saved = bool(r.get("saved"))
        self.since_save = 0
        self.log(f"Saved project ({why}) in {time.time() - t0:.1f} s")

    # -- run -------------------------------------------------------------
    def run(self) -> Summary:
        try:
            if self.continue_from:
                self.new_seq_id = self.continue_from["id"]
                self.summary.new_sequence = self.continue_from["name"] + " (continued, no new stage made)"
                self.log(f"Continuing on '{self.continue_from['name']}' (no new stage made).")
            elif not self.make_stage():
                self.log("Stopping: the new stage didn't come out right, so nothing else was done.")
                return self.summary
            clips = self.list_clips() if (self.do_colour or self.do_warp) else []
            if self.do_colour and not self.stop.is_set():
                self.colour(clips)
            if self.do_warp and not self.stop.is_set():
                self.warp(clips)
            if self.stop.is_set():
                self.summary.stopped = True
            self.save("end of run")
            if self.do_render:
                if self.stop.is_set():
                    self.summary.rendered = "skipped (you pressed Stop)"
                    self.log("Render skipped because you pressed Stop.")
                else:
                    self.render()
        except (BridgeError, JsxError) as e:
            self.summary.errors.append(str(e))
            self.log(f"ERROR from Premiere: {e}")
        return self.summary


def _js(s: str) -> str:
    """A Python string as a safe ExtendScript string literal."""
    import json
    return json.dumps(s, ensure_ascii=True)


def format_summary(s: Summary) -> list[str]:
    lines = ["", "=== SUMMARY ===",
             f"New sequence:     {s.new_sequence or '(none created)'}",
             f"Clips coloured:   {s.coloured}",
             f"Nests stabilised: {s.stabilised}"]
    if s.colour_failed or s.warp_failed:
        lines.append("Check these by hand:")
        for clip, tc, why in s.colour_failed:
            lines.append(f"   colour  {tc}  {clip}  ({why})")
        for clip, tc, why in s.warp_failed:
            lines.append(f"   warp    {tc}  {clip}  ({why})")
    else:
        lines.append("Clips needing a manual check: none")
    for e in s.errors:
        lines.append(f"Problem: {e}")
    if s.rendered is not None:
        lines.append(f"Render In to Out: {s.rendered}")
    lines.append("Project saved." if s.saved else "Project NOT saved.")
    if s.stopped:
        lines.append("Stopped early by you.")
    return lines
