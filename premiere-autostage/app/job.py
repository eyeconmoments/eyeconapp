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


def preflight(bridge: Bridge, log=None) -> ProjectInfo:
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
    state, waited = None, 0
    while state is None:
        try:
            state = bridge.call("AS.projectState()", timeout=30)
        except BridgeError as e:
            why = premiere_proc.why_no_answer(bridge)
            if why.startswith("Premiere is busy") and waited < 120:   # wait up to ~2 min for a busy Premiere
                if log:
                    log(f"   Premiere is busy, waiting for it... ({waited + 30} s)")
                waited += 30
                continue
            raise PreflightError(why if why else str(e))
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
    sweep: str | None = None      # final colour sweep result
    rendered: str | None = None   # None = not asked; otherwise what happened
    stopped: bool = False
    errors: list = field(default_factory=list)


class Job:
    def __init__(self, bridge: Bridge, log, progress, stop: threading.Event,
                 source: StageChoice, new_name: str, do_colour: bool, do_warp: bool,
                 max_clips: int = 0, pause: threading.Event | None = None, background: bool = False,
                 continue_from: dict | None = None, do_render: bool = False,
                 resume: dict | None = None,
                 skip_keywords: list | None = None, skip_label_code: int | None = None):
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
        self.resume = resume          # a resume.load() state: pick up after a crash
        self.skip_keywords = skip_keywords or []
        self.skip_label_code = skip_label_code
        self.seq_name = None
        self.only_colour = None       # sweep/check runs: only these (start, track) clips
        self.only_warp = None
        self.unlocked = []            # tracks this run unlocked (locked again at the end)
        self.live = {"phase": self._first_phase(), "after": None}
        self.summary = Summary()
        self.since_save = 0
        # Live status push — wrap progress so every update is forwarded (throttled).
        # The pusher is a no-op when status_push_url/token aren't set in settings.
        from . import status_push as _sp
        _orig_progress = progress
        _self = self
        def _progress_with_push(step, done, total, detail=""):
            _orig_progress(step, done, total, detail)
            _self._pusher.on_progress(step, done, total)
        self._pusher = _sp._NullPusher()   # replaced in run() once seq_name is known
        self.progress = _progress_with_push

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
        self.seq_name = r.get("newName")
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
            c["action"], c["reason"] = classify.classify(
                c, skip_keywords=self.skip_keywords, skip_label_code=self.skip_label_code)
            c["tc"] = timecode(c["start"] - zero, fps)
        return clips

    def init_pending_labels(self, clips):
        """Mark every to-be-processed clip Lavender (4 = pending) so pre-existing teal/orange
        clips are clearly distinguished from ones this run will touch.
        Skips: already-SKIP clips, clips matching skip_label_code (user's skip colour),
        and (on resume) clips already done (teal=3 or orange=8)."""
        from . import classify
        PENDING = 4           # Lavender
        DONE_LABELS = {3, 8}  # Caribbean=colour done, Mango=warp done
        for c in clips:
            if c["action"] == classify.SKIP:
                continue
            label = c.get("labelColor")
            if self.skip_label_code is not None and label == self.skip_label_code:
                continue
            if self.resume and label in DONE_LABELS:
                continue
            args = (f"{_js(self.new_seq_id)}, {c['track']}, {c['index']}, {_js(c['name'])}, {c['start']!r}")
            try:
                self.bridge.call(f"AS.setClipLabel({args}, {PENDING})", timeout=10)
            except Exception:
                pass

    def colour(self, clips, sweeping: bool = False) -> list:
        """Auto on each clip. `sweeping`: redoing clips the final sweep found uncoloured."""
        from . import classify, uiinspect
        from .colour import AutoClicker, ColourAbort, ConsecutiveFailTracker, colour_clip, preflight_colour
        step = "2b. Final sweep" if sweeping else "2. Colour"
        targets = [c for c in clips if c["action"] in (classify.COLOUR, classify.COLOUR_WARP)]
        if not sweeping:
            for c in clips:
                if c["action"] == classify.SKIP:
                    self.log(f"   skip  V{c['track']} {c['tc']}  {c['name']}  ({c['reason']})")
            if self.max_clips:
                targets = targets[:self.max_clips]
                self.log(f"TEST MODE: colouring only the first {len(targets)} clips.")
        total = len(targets)
        if not total:
            return targets
        self.log(f"{'Final sweep: re-colouring' if sweeping else 'Colour:'} {total} clips, in timeline order. "
                 "Please don't touch the mouse.")
        self.prepare_tracks()
        pid = premiere_proc.find_premiere()[0].pid
        clicker = AutoClicker(pid, self.log, background=self.background)
        if self.background:
            self.log("Background mode: clicking without moving the mouse (experimental).")
        windows = premiere_proc.premiere_windows([pid])
        if windows and not self.background:
            uiinspect.bring_to_front(windows[0].hwnd)

        # Pre-flight: test the first clip before committing to the full run.
        # On success the first clip is already coloured; skip it in the main loop.
        preflight_done = False
        if not sweeping and targets:
            pf_result = preflight_colour(self.bridge, clicker, self.new_seq_id, targets[0], _js, self.log)
            if isinstance(pf_result, str):  # error message
                self.log(f"   PRE-FLIGHT FAILED: {pf_result}")
                self.summary.errors.append(pf_result)
                self.summary.stopped = True
                return targets
            # Pre-flight succeeded — first clip is coloured; account for it now
            self.summary.coloured += 1
            preflight_done = True
            if not sweeping:
                self._done_clip(targets[0])
            pf_args = (f"{_js(self.new_seq_id)}, {targets[0]['track']}, {targets[0]['index']}, "
                       f"{_js(targets[0]['name'])}, {targets[0]['start']!r}")
            try:
                self.bridge.call(f"AS.setClipLabel({pf_args}, 3)", timeout=10)  # 3=Caribbean (teal)
            except Exception:
                pass
            self.since_save += 1

        fail_tracker = ConsecutiveFailTracker()
        bg_fails = 0
        elapsed_times: list[float] = []
        n = 0
        # Start from index 1 if the pre-flight already handled targets[0]
        loop_targets = targets[1:] if preflight_done else targets
        for n, c in enumerate(loop_targets, start=2 if preflight_done else 1):
            self.wait_if_paused(step, n - 1, total)
            if self.stop.is_set():
                self.summary.stopped = True
                self.log("Stopped by you.")
                break
            self.progress(step, n - 1, total, f"{c['tc']}  {c['name'][:50]}")
            args_colour = (f"{_js(self.new_seq_id)}, {c['track']}, {c['index']}, {_js(c['name'])}, {c['start']!r}")
            try:
                res = colour_clip(self.bridge, clicker, self.new_seq_id, c, _js, fail_tracker)
            except ColourAbort as e:
                self.log(f"   STOPPED at {c['tc']} {c['name']}: {e}")
                self.summary.errors.append(str(e))
                self.summary.stopped = True
                break
            except JsxError as e:
                self.summary.colour_failed.append((c["name"], c["tc"], str(e)))
                self.log(f"   FAIL  V{c['track']} {c['tc']}  {c['name']}: {e}")
                if not sweeping:
                    self._done_clip(c)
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

            # Per-clip timing
            elapsed_times.append(res.elapsed)
            avg = sum(elapsed_times) / len(elapsed_times)
            slow_flag = ""
            if len(elapsed_times) >= 3 and res.elapsed > 2.5 * avg:
                slow_flag = f" [SLOW: {res.elapsed:.1f}s vs avg {avg:.1f}s]"
                self.log(f"   (slow clip: took {res.elapsed:.1f} s, average so far is {avg:.1f} s)")

            if res.ok:
                self.summary.coloured += 1
                tries = f", try {res.attempts}" if res.attempts > 1 else ""
                self.log(f"   ok    V{c['track']} {c['tc']}  {c['name']}  "
                         f"[{res.elapsed:.1f}s{tries}]{slow_flag} {res.detail}")
                try:
                    self.bridge.call(f"AS.setClipLabel({args_colour}, 3)", timeout=10)  # 3=Caribbean (teal)
                except Exception:
                    pass
            else:
                self.summary.colour_failed.append((c["name"], c["tc"], res.detail))
                self.log(f"   CHECK V{c['track']} {c['tc']}  {c['name']}  "
                         f"[{res.elapsed:.1f}s]{slow_flag}: {res.detail}")
            if not sweeping:
                self._done_clip(c)
            self.since_save += 1
            if self.since_save >= 10:
                self.save(f"after {n} clips")
        self.progress(step, min(n, total), total)
        return targets

    def prepare_tracks(self):
        """Target every video track (V1, V2, V3...) so Lumetri works on the clip we select,
        whichever track it is on, and unlock locked tracks (locked again at the end)."""
        r = self.bridge.call(f"AS.targetAllVideo({_js(self.new_seq_id)})", timeout=60) or {}
        msg = f"   Video tracks targeted: {', '.join(r.get('targeted') or []) or 'none'}"
        if r.get("failed"):
            msg += f"; could NOT target {', '.join(r['failed'])}"
        self.log(msg)
        for t in r.get("unlocked") or []:
            if t not in self.unlocked:
                self.unlocked.append(t)
                self.log(f"   {t} was locked: unlocked it for now (locked again at the end).")
        if r.get("stillLocked"):
            self.log(f"   WARNING: {', '.join(r['stillLocked'])} is locked and couldn't be unlocked - "
                     "its clips can't be coloured. Unlock it in Premiere.")

    def relock(self):
        if self.unlocked:
            import json
            self.bridge.call(f"AS.relock({_js(self.new_seq_id)}, {json.dumps(self.unlocked)})", timeout=60)
            self.log(f"   Locked {', '.join(self.unlocked)} again.")
            self.unlocked = []

    def uncoloured(self, scope: list) -> list:
        """The clips in `scope` that have no Lumetri, or Lumetri still at its defaults."""
        report = self.bridge.call(f"AS.colourReport({_js(self.new_seq_id)})", timeout=900) or []
        by_key = {(r["track"], round(r["start"], 3)): r for r in report}
        bad = []
        for c in scope:
            r = by_key.get((c["track"], round(c["start"], 3)))
            if not r or not r.get("coloured"):
                c["why"] = "no Lumetri" if not (r and r.get("hasLumetri")) else "Lumetri not on Auto"
                bad.append(c)
        return bad

    def _reconcile(self, redone: list, still: list):
        """The hand-check list is what is still wrong now: drop redone clips that are fine,
        and list each one still uncoloured exactly once."""
        key = lambda c: (c["name"], c["tc"])  # noqa: E731
        redone_keys, still_keys = {key(c) for c in redone}, {key(c) for c in still}
        kept, seen = [], set()
        for f in self.summary.colour_failed:
            k = (f[0], f[1])
            if (k not in redone_keys or k in still_keys) and k not in seen:
                kept.append(f)
                seen.add(k)
        for c in still:
            if key(c) not in seen:
                kept.append((c["name"], c["tc"], f"still not coloured after the sweep ({c['why']})"))
                seen.add(key(c))
        self.summary.colour_failed = kept

    def sweep_colour(self, scope: list):
        """Final sweep: read back every clip, redo any that aren't coloured, check again."""
        from . import classify
        scope = [c for c in scope if c["action"] in (classify.COLOUR, classify.COLOUR_WARP)]
        if not scope or self.stop.is_set() or self.summary.stopped:
            return
        self.progress("2b. Final sweep", 0, 1, "checking every clip on every track")
        self.log(f"Final sweep: checking all {len(scope)} clips on every track are coloured...")
        bad = self.uncoloured(scope)
        if not bad:
            self.summary.sweep = f"all {len(scope)} clips coloured"
            self.log(f"   All {len(scope)} clips are coloured.")
            return
        for c in bad:
            self.log(f"   NOT COLOURED  V{c['track']} {c['tc']}  {c['name']}  ({c['why']})")
        self.colour(bad, sweeping=True)
        still = self.uncoloured(bad)
        fixed = len(bad) - len(still)
        self._reconcile(bad, still)
        self.summary.sweep = (f"{len(bad)} of {len(scope)} clips weren't coloured; fixed {fixed}"
                              + (f", {len(still)} still need a hand check" if still else ""))
        self.log(f"   Final sweep: {self.summary.sweep}.")

    def warp(self, clips):
        from . import classify, uiinspect
        from .warp import StatusReader, clean_up_failed, stabilise_nest
        nests = [c for c in clips if c["action"] == classify.COLOUR_WARP]
        if self.live["phase"] != "warp":
            self.live = {"phase": "warp", "after": None}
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
            _n, _c, _total = n, c, total

            def _warp_progress(warp_text, __n=_n, __c=_c, __total=_total):
                self.progress("3. Warp", __n - 1, __total, f"{__c['tc']}  {__c['name'][:40]}  {warp_text}")

            try:
                res = stabilise_nest(self.bridge, args, c, pid, reader, self.log, trace=True,
                                     progress_fn=_warp_progress)
            except JsxError as e:
                res = None
                self.summary.warp_failed.append((c["name"], c["tc"], str(e)))
                self.log(f"   FAIL  {c['name']}: {e}")
                clean_up_failed(self.bridge, args, self.log)
            if res is not None:
                if res.ok:
                    self.summary.stabilised += 1
                    self.log(f"   ok    {c['name']}  stabilised in {res.seconds:.0f}s  {res.detail}")
                    try:
                        self.bridge.call(f"AS.setClipLabel({args}, 8)", timeout=10)  # 8=Mango (orange)
                    except Exception:
                        pass
                else:
                    self.summary.warp_failed.append((c["name"], c["tc"], res.detail))
                    self.log(f"   FAIL  {c['name']}: {res.detail}")
                    clean_up_failed(self.bridge, args, self.log)
            self._done_clip(c)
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
            self.live = {"phase": "done", "after": None}
        self.progress("4. Render In to Out", 1, 1)
        self.save("after render")

    def start_resume(self) -> bool:
        from .resume import PHASE_TEXT, describe
        st = self.resume
        self.log(f"Resuming {describe(st)}")
        info = self.bridge.call(f"AS.openSeq({_js(st['seq_id'])}, {_js(st.get('seq_name') or '')})", timeout=60)
        if not info:
            msg = (f"Can't find the sequence '{st.get('seq_name')}' in the open project. "
                   "Open the project it was in and try again.")
            self.log(f"ERROR: {msg}")
            self.summary.errors.append(msg)
            return False
        self.new_seq_id, self.seq_name = info["id"], info["name"]
        self.summary.new_sequence = info["name"] + " (resumed)"
        self.do_colour = bool(st.get("do_colour"))
        self.do_warp = bool(st.get("do_warp"))
        self.do_render = bool(st.get("do_render"))
        self.only_colour = st.get("only_colour")
        self.only_warp = st.get("only_warp", st.get("only"))
        self.live = {"phase": st["phase"], "after": st.get("after"),
                     "after_tc": st.get("after_tc"), "after_name": st.get("after_name")}
        self.log(f"   opened '{info['name']}'. Carrying on with {PHASE_TEXT[st['phase']]}"
                 + (f" after {st.get('after_tc')}." if st.get("after") else " from the start of it."))
        return True

    def warp_findings(self, clips: list) -> tuple[list, str]:
        """Nests whose Warp isn't analysed, is missing, doubled or not on Position.
        Returns (nests to redo, one-paragraph description)."""
        from . import classify
        from .warp import DONE_COUNTER, WARP_POSITION, num
        nests = [c for c in clips if c["action"] == classify.COLOUR_WARP]
        if not nests:
            return [], "no nests"
        report = self.bridge.call(f"AS.warpReport({_js(self.new_seq_id)})", timeout=600) or []
        by_key = {(w["track"], round(w["start"], 3)): w for w in report}
        no_warp, not_done, doubled, wrong_method, counters = [], [], [], [], {}
        for c in nests:
            w = by_key.get((c["track"], round(c["start"], 3)))
            if not w:
                no_warp.append(c)
                continue
            k = num(w.get("counter"))
            k = int(k) if k is not None else w.get("counter")
            counters[k] = counters.get(k, 0) + 1
            c["warp"] = w
            if num(w.get("counter")) != DONE_COUNTER:
                not_done.append(c)
            elif (w.get("count") or 1) > 1:
                doubled.append(c)
            elif num(w.get("method")) is not None and num(w.get("method")) != WARP_POSITION:
                wrong_method.append(c)
        ok = len(nests) - len(no_warp) - len(not_done) - len(doubled) - len(wrong_method)
        self.log(f"   {len(nests)} nests: {ok} analysed OK, {len(not_done)} with Warp NOT analysed, "
                 f"{len(no_warp)} with no Warp, {len(doubled)} with Warp twice, "
                 f"{len(wrong_method)} not on Method: Position.")
        if counters:
            self.log("   (Warp status numbers seen: " + ", ".join(
                f"{k}: {v}" for k, v in sorted(counters.items(), key=lambda kv: str(kv[0]))) +
                f"  -  {DONE_COUNTER} means finished)")
        for label, group in (("NOT ANALYSED", not_done), ("NO WARP", no_warp),
                             ("WARP TWICE", doubled), ("NOT POSITION", wrong_method)):
            for c in group:
                extra = f"  (status {c['warp'].get('counter')})" if c.get("warp") else ""
                self.log(f"   {label:12} V{c['track']} {c['tc']}  {c['name']}{extra}")
        todo = sorted(not_done + no_warp + doubled + wrong_method, key=lambda c: (c["start"], c["track"]))
        text = (f"{len(not_done)} nests have Warp but it isn't analysed\n"
                f"{len(no_warp)} nests have no Warp at all\n"
                f"{len(doubled) + len(wrong_method)} have Warp twice or not on Position")
        return todo, text

    def _open_active(self, what: str):
        info = self.bridge.call("AS.activeInfo()", timeout=20)
        if not info:
            self.log("No sequence is open in Premiere's timeline.")
            return None
        self.new_seq_id, self.seq_name = info["id"], info["name"]
        self.summary.new_sequence = f"{info['name']} ({what})"
        return info

    def check_warp(self, ask) -> Summary | None:
        """Find nests on the open sequence whose Warp isn't analysed (or that have no Warp),
        then, if `ask(message)` says yes, redo them one at a time."""
        info = self._open_active("Warp check")
        if not info:
            return None
        self.log(f"Checking Warp on every nest of '{info['name']}'...")
        self.progress("Checking Warp", 0, 1, "reading the timeline")
        todo, text = self.warp_findings(self.list_clips())
        self.progress("Checking Warp", 1, 1)
        if not todo:
            self.log("All nests are stabilised and analysed. Nothing to do.")
            return self.summary
        if not ask(f"On '{info['name']}':\n\n{text}\n\n"
                   f"Redo Warp on these {len(todo)} nests now, one at a time (fresh Warp, Method: Position), "
                   "and save?\n\nThe list is in the log."):
            self.log("Left as it is.")
            return self.summary
        return self._fix(colour=[], nests=todo, why="end of Warp check")

    def check_colour(self, ask) -> Summary | None:
        """List the clips on the open sequence that have no Lumetri Color at all (titles,
        graphics etc. are left out), then, if `ask(message)` says yes, Auto them."""
        from . import classify
        info = self._open_active("colour check")
        if not info:
            return None
        self.log(f"Checking every clip of '{info['name']}' for Lumetri Color...")
        self.progress("Checking colour", 0, 1, "reading the timeline")
        clips = self.list_clips()
        scope = [c for c in clips if c["action"] in (classify.COLOUR, classify.COLOUR_WARP)]
        bad = [c for c in scope if not c.get("hasLumetri")]
        self.progress("Checking colour", 1, 1)
        tracks = sorted({c["track"] for c in bad})
        self.log(f"   {len(scope)} clips to colour: {len(scope) - len(bad)} have Lumetri, "
                 f"{len(bad)} have NO Lumetri" + (f" (on {', '.join(f'V{t}' for t in tracks)})" if bad else "") + ".")
        for c in bad:
            self.log(f"   NO LUMETRI  V{c['track']} {c['tc']}  {c['name']}")
        if not bad:
            self.summary.sweep = f"all {len(scope)} clips have Lumetri"
            self.log("Every clip has Lumetri. Nothing to do.")
            return self.summary
        if not ask(f"On '{info['name']}':\n\n{len(bad)} clips have no Lumetri Color"
                   + (f" (on {', '.join(f'V{t}' for t in tracks)})" if tracks else "") +
                   f".\n\nAdd Lumetri and press Auto on these {len(bad)} clips now, then save?"
                   "\n\nThe list is in the log."):
            self.log("Left as it is.")
            return self.summary
        return self._fix(colour=bad, nests=[], why="end of colour check")

    def final_sweep(self, ask) -> Summary | None:
        """Check every clip on every track of the open sequence: coloured? nests analysed?
        Then, if `ask(message)` says yes, fix what isn't."""
        from . import classify
        info = self._open_active("final sweep")
        if not info:
            return None
        self.log(f"Final sweep of '{info['name']}': checking colour on every clip of every track, "
                 "and Warp on every nest...")
        self.progress("Final sweep", 0, 1, "reading the timeline")
        clips = self.list_clips()
        scope = [c for c in clips if c["action"] in (classify.COLOUR, classify.COLOUR_WARP)]
        bad = self.uncoloured(scope)
        self.log(f"   Colour: {len(scope) - len(bad)} of {len(scope)} clips coloured, {len(bad)} not.")
        for c in bad:
            self.log(f"   NOT COLOURED  V{c['track']} {c['tc']}  {c['name']}  ({c['why']})")
        todo, text = self.warp_findings(clips)
        self.progress("Final sweep", 1, 1)
        if not bad and not todo:
            self.summary.sweep = f"all {len(scope)} clips coloured, all nests analysed"
            self.log("Everything is coloured and every nest is stabilised and analysed. Nothing to do.")
            return self.summary
        if not ask(f"On '{info['name']}':\n\n"
                   f"{len(bad)} clips aren't coloured\n{text}\n\n"
                   f"Fix them now (Auto on {len(bad)} clips, then Warp on {len(todo)} nests, one at a time) "
                   "and save?\n\nThe list is in the log."):
            self.log("Left as it is.")
            return self.summary
        return self._fix(colour=bad, nests=todo, why="end of final sweep")

    def _fix(self, colour: list, nests: list, why: str) -> Summary:
        """Redo just these clips / nests (resumable after a crash)."""
        self.do_colour, self.do_warp, self.do_render = bool(colour), bool(nests), False
        self.only_colour = [[c["start"], c["track"]] for c in colour]
        self.only_warp = [[c["start"], c["track"]] for c in nests]
        self.live = {"phase": self._first_phase(), "after": None}
        self._write_state()
        if colour:
            self.colour(colour, sweeping=True)
            still = self.uncoloured(colour) if not self.stop.is_set() and not self.summary.stopped else []
            self.summary.sweep = (f"re-coloured {len(colour) - len(still)} of {len(colour)} clips"
                                  + (f", {len(still)} still need a hand check" if still else ""))
            self._reconcile(colour, still)
        if nests and not self.stop.is_set():
            self.warp(nests)
        self.relock()
        if self.stop.is_set():
            self.summary.stopped = True
        else:
            self.live = {"phase": "done", "after": None}
        self.save(why)
        return self.summary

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
        self._write_state()

    # -- resume bookkeeping ------------------------------------------------
    def _first_phase(self) -> str:
        return ("colour" if self.do_colour else "warp" if self.do_warp
                else "render" if self.do_render else "done")

    def _done_clip(self, c):
        self.live.update(after=[c["start"], c["track"]], after_tc=c.get("tc"), after_name=c.get("name"))

    def _write_state(self):
        if not getattr(self, "new_seq_id", None):
            return
        from . import resume
        st = dict(self.live, seq_id=self.new_seq_id, seq_name=self.seq_name,
                  do_colour=self.do_colour, do_warp=self.do_warp, do_render=self.do_render,
                  background=self.background, only_colour=self.only_colour, only_warp=self.only_warp)
        resume.write(st)

    def _verify_warp(self, warp_clips: list):
        """After the warp phase: check every nest is actually done; log and record any that aren't."""
        from . import classify
        from .warp import DONE_COUNTER, num
        if not warp_clips:
            return
        nests = [c for c in warp_clips if c["action"] == classify.COLOUR_WARP]
        if not nests:
            return
        self.log("Warp verification: checking all nests are analysed...")
        try:
            report = self.bridge.call(f"AS.warpReport({_js(self.new_seq_id)})", timeout=600) or []
        except Exception as e:
            self.log(f"   Warp verification skipped (couldn't read report): {e}")
            return
        by_key = {(w["track"], round(w["start"], 3)): w for w in report}
        already_failed = {(n, t) for n, t, _ in self.summary.warp_failed}
        missed = []
        for c in nests:
            if (c["name"], c["tc"]) in already_failed:
                continue
            w = by_key.get((c["track"], round(c["start"], 3)))
            if not w or num(w.get("counter")) != DONE_COUNTER:
                status = w.get("counter") if w else "no Warp"
                missed.append((c["name"], c["tc"], f"warp not analysed after run (status {status})"))
                self.log(f"   NOT DONE  V{c['track']} {c['tc']}  {c['name']}  (status {status})")
        if missed:
            self.summary.warp_failed.extend(missed)
            self.log(f"   {len(missed)} nest(s) are not fully analysed — listed in the summary.")
        else:
            self.log(f"   All {len(nests)} nests confirmed analysed.")

    def _send_email(self):
        """Send a run-summary email if the user has configured a notify address."""
        try:
            from . import notify
            notify.send_summary(self.summary, seq_name=getattr(self, "seq_name", None), log=self.log)
        except Exception as e:
            self.log(f"   Email: unexpected error — {e}")

    # -- run -------------------------------------------------------------
    def run(self) -> Summary:
        from .resume import after_filter
        try:
            after = None
            if self.resume:
                if not self.start_resume():
                    return self.summary
                after = self.resume.get("after")
            elif self.continue_from:
                self.new_seq_id = self.continue_from["id"]
                self.seq_name = self.continue_from["name"]
                self.summary.new_sequence = self.continue_from["name"] + " (continued, no new stage made)"
                self.log(f"Continuing on '{self.continue_from['name']}' (no new stage made).")
            elif not self.make_stage():
                self.log("Stopping: the new stage didn't come out right, so nothing else was done.")
                return self.summary
            else:
                self.save("new stage made")
            phase = self.live["phase"]
            need = (self.do_colour and phase == "colour") or (self.do_warp and phase in ("colour", "warp"))
            clips = self.list_clips() if need else []
            colour_clips, warp_clips = _only(clips, self.only_colour), _only(clips, self.only_warp)
            if clips and not self.stop.is_set():
                self.init_pending_labels(clips)
                from . import status_push as _sp
                self._pusher = _sp.make_pusher(self.seq_name or self.new_name)
            if self.do_colour and phase == "colour" and not self.stop.is_set():
                if self.only_colour is not None:       # resuming a sweep: just redo those clips
                    self.colour(after_filter(colour_clips, after), sweeping=True)
                else:
                    done = self.colour(after_filter(colour_clips, after))
                    # final sweep: the whole scope (all clips, or just the test clips)
                    self.sweep_colour(done if self.max_clips else colour_clips)
            if self.do_warp and phase in ("colour", "warp") and not self.stop.is_set():
                self.warp(after_filter(warp_clips, after) if phase == "warp" else warp_clips)
                if not self.stop.is_set():
                    self._verify_warp(warp_clips)
            self.relock()
            if self.stop.is_set():
                self.summary.stopped = True
            else:
                self.live = {"phase": "render" if (self.do_render and phase != "done") else "done", "after": None}
            self.save("end of run")
            if self.do_render:
                if self.stop.is_set():
                    self.summary.rendered = "skipped (you pressed Stop)"
                    self.log("Render skipped because you pressed Stop.")
                elif self.live["phase"] == "render":
                    self.render()
        except (BridgeError, JsxError) as e:
            self.summary.errors.append(str(e))
            self.summary.stopped = True
            self.log(f"ERROR from Premiere: {e}")
            if isinstance(e, BridgeError):
                self.log("   " + premiere_proc.why_no_answer(self.bridge))
                self.log("   Everything up to the last save is kept; 'Resume where it stopped' carries on from there.")
        finally:
            self._pusher.finish(self.summary)
            self._send_email()
        return self.summary


def _only(clips: list, keys) -> list:
    if keys is None:
        return clips
    keep = {(round(float(a), 3), int(b)) for a, b in keys}
    return [c for c in clips if (round(c["start"], 3), c["track"]) in keep]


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
    if s.sweep:
        lines.append(f"Final sweep:      {s.sweep}")
    if s.rendered is not None:
        lines.append(f"Render In to Out: {s.rendered}")
    lines.append("Project saved." if s.saved else "Project NOT saved.")
    if s.stopped:
        lines.append("Stopped early by you.")
    return lines
