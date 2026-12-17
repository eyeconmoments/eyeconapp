"""Stage 0: read-only checks of everything the automation will rely on.

Nothing here changes the Premiere project. It reports:
  1. PC: monitors and their scaling
  2. Premiere: running? version? its windows and which monitor they're on
  3. Bridge panel: installed, reachable, ExtendScript and QE DOM working
  4. Project: sequences, films and what "make a new stage" would create
  5. Active sequence: every clip and what the tool would do to it,
     plus the Lumetri / Warp Stabilizer settings the script can read
  6. Can Windows accessibility (pywinauto) see the Lumetri Auto button?
  7. Can Windows OCR read Premiere's panels (Auto button, Warp status)?
"""
from __future__ import annotations

import json
import re
import threading
import time
from datetime import datetime
from pathlib import Path

from . import classify, paths, premiere_proc, screen, stages
from .bridge import Bridge, BridgeError, JsxError

LUMETRI_KEYS = re.compile(r"^(exposure|contrast|highlights|shadows|whites|blacks|temperature|"
                          r"tint|saturation|auto.*)$", re.I)
WARP_STATUS = re.compile(r"analy[sz]ing|stabili[sz]ing|step\s*\d\s*of\s*\d|background", re.I)


def timecode(seconds: float, fps: float | None) -> str:
    fps = fps or 25.0
    nominal = round(fps)
    frames = int(round(seconds * fps))
    ff = frames % nominal
    total = frames // nominal
    return f"{total // 3600:02d}:{total // 60 % 60:02d}:{total % 60:02d}:{ff:02d}"


class Diagnostics:
    def __init__(self, log, stop_event: threading.Event | None = None):
        self.log = log
        self.stop = stop_event or threading.Event()
        self.report: dict = {"started": datetime.now().isoformat(), "tool": paths.APP_VERSION}
        self.results: list[tuple[str, str, str]] = []  # (status, check, detail)
        self.folder = paths.output_root() / "diagnostics" / datetime.now().strftime("%Y%m%d-%H%M%S")
        self.folder.mkdir(parents=True, exist_ok=True)
        self.premiere: list = []
        self.windows: list = []
        self.monitors: list = []

    # -- helpers ---------------------------------------------------------
    def result(self, status: str, check: str, detail: str = ""):
        self.results.append((status, check, detail))
        self.log(f"[{status}] {check}" + (f": {detail}" if detail else ""))

    def section(self, title: str):
        self.log("")
        self.log(f"=== {title} ===")

    def step(self, title, fn):
        if self.stop.is_set():
            return
        self.section(title)
        try:
            fn()
        except Exception as e:  # a failed check must not stop the others
            self.result("FAIL", title, f"{type(e).__name__}: {e}")

    # -- checks ----------------------------------------------------------
    def check_pc(self):
        import platform
        self.log(f"Windows {platform.version()} ({platform.release()}), tool {paths.APP_VERSION}")
        self.monitors = screen.monitors()
        for m in self.monitors:
            self.log(f"Monitor {m.index}{' (primary)' if m.primary else ''}: {m.rect[2]-m.rect[0]}x"
                     f"{m.rect[3]-m.rect[1]} at ({m.rect[0]},{m.rect[1]}), scaling {m.scale*100:.0f}%")
        self.report["monitors"] = [m.__dict__ for m in self.monitors]
        self.result("OK", "Monitors detected", f"{len(self.monitors)}")

    def check_premiere(self):
        self.premiere = premiere_proc.find_premiere()
        self.report["premiere_processes"] = [p.__dict__ for p in self.premiere]
        if not self.premiere:
            self.result("FAIL", "Premiere Pro running", "not found - open Premiere 2023 with your test project")
            return
        if len(self.premiere) > 1:
            self.result("WARN", "Premiere Pro running", f"{len(self.premiere)} copies are open; keep only one")
        p = self.premiere[0]
        major = int((p.version or "0").split(".")[0] or 0)
        ok = major >= 23
        note = "" if major == 23 else (" - newer than 2023: run this check fully before relying on it"
                                       if ok else " - too old, needs 23.x or newer")
        self.result("OK" if ok else "WARN", "Premiere Pro running", f"version {p.version} (pid {p.pid}){note}")
        self.windows = premiere_proc.premiere_windows([q.pid for q in self.premiere])
        self.report["premiere_windows"] = []
        for i, w in enumerate(self.windows):
            mon = screen.monitor_for((w.rect[0] + w.rect[2]) // 2, (w.rect[1] + w.rect[3]) // 2, self.monitors)
            self.log(f"Window {i+1}: '{w.title[:70]}' class={w.cls} {w.size[0]}x{w.size[1]} "
                     f"on monitor {mon.index if mon else '?'}")
            self.report["premiere_windows"].append({"title": w.title, "class": w.cls, "rect": w.rect,
                                                    "monitor": mon.index if mon else None})

    def check_bridge(self):
        from . import panel_install
        inst = panel_install.installed_version()
        self.log(f"Panel installed: {inst or 'no'} (bundled with this tool: {panel_install.bundled_version()})")
        self.log(f"Unsigned panels allowed (PlayerDebugMode): {panel_install.debug_mode_enabled()}")
        if not inst:
            self.result("FAIL", "Bridge panel installed", "click 'Install Premiere panel', then restart Premiere")
            return
        self.bridge = Bridge()
        hello = self.bridge.hello()
        self.result("OK", "Bridge panel reachable", f"panel v{hello.get('panel')}")
        t0 = time.time()
        ping = self.bridge.call("AS.ping()", timeout=20)
        self.result("OK", "ExtendScript runs", f"Premiere reports version {ping.get('version')} "
                    f"in {int((time.time()-t0)*1000)} ms")

    def check_project(self):
        if not getattr(self, "bridge", None):
            self.result("SKIP", "Project checks", "bridge not available")
            return
        self.log("Reading project (read-only)...")
        diag = self.bridge.call("AS.diagnose(5000)", timeout=600)
        self.report["premiere"] = diag
        proj = diag.get("project") or {}
        if not proj.get("path"):
            self.result("FAIL", "Project open", "no project is open")
            return
        self.result("OK", "Project open", f"{proj.get('name')} ({proj.get('path')})")

        seqs = diag.get("sequences") or []
        self.log(f"{len(seqs)} sequences in project")
        films = stages.group_films(seqs)
        names = [s["name"] for s in seqs]
        if not films:
            self.result("WARN", "Stage sequences", "no sequence names contain 'Stage <number>'")
        for f in films:
            plan = stages.plan_next(f, names)
            nums = sorted({s.number for s, _ in f.sequences})
            bin_path = plan["source_seq"].get("treePath")
            self.log(f"Film '{f.label}': stages {nums}; latest '{plan['source']}' in bin {bin_path!r}")
            self.log(f"   Stage 1 would create: '{plan['new_name']}'")
            for prob in plan["problems"]:
                self.result("WARN", f"Film '{f.label}'", prob)
        if films:
            self.result("OK", "Stage sequences", f"{len(films)} film(s) found")

        qe = diag.get("qe") or {}
        good = qe.get("enabled") is True and qe.get("lumetriEffect") is True and qe.get("warpEffect") is True
        self.result("OK" if good else "FAIL", "QE DOM (needed to add effects)", json.dumps(qe))

        survey = diag.get("survey")
        if not survey:
            self.result("WARN", "Active sequence", "no sequence is open in the timeline - open one and re-run")
            return
        self.survey_report(survey)

    def survey_report(self, survey: dict):
        fps = survey.get("fps")
        clips = survey.get("clips") or []
        self.log(f"Active sequence '{survey['name']}': {survey.get('videoTracks')} video tracks, "
                 f"{len(clips)} clips, {fps and round(fps, 3)} fps"
                 + (" (list truncated)" if survey.get("truncated") else ""))
        counts = {}
        shown = 0
        for c in sorted(clips, key=lambda c: (c["start"], c["track"])):
            action, reason = classify.classify(c)
            counts[action] = counts.get(action, 0) + 1
            # Show every skipped clip (so wrong skips are visible) but only a sample of the rest.
            if action != classify.SKIP and shown >= 25:
                continue
            shown += action != classify.SKIP
            fx = [x.split(" | ")[0] for x in c.get("components", [])]
            fx = [x for x in fx if x not in ("Motion", "Opacity", "Time Remapping")]
            self.log(f"  V{c['track']} {timecode(c['start'] - (survey.get('zeroPoint') or 0), fps)} "
                     f"{c['name'][:40]!r}: {action.upper()} ({reason})"
                     + (f"  effects: {', '.join(fx)}" if fx else ""))
            if action == classify.SKIP and c.get("columns"):
                self.log(f"      details: {str(c['columns'])[:300]}")
        self.result("OK", "Clip survey", ", ".join(f"{k}: {v}" for k, v in sorted(counts.items())))

        lp = survey.get("lumetriProps")
        if lp:
            props = lp["props"]
            self.log(f"Lumetri Color on '{lp['clip']}' exposes {len(props)} values to scripts (full list in report.json)")
            for p in props:
                if LUMETRI_KEYS.match(str(p["name"]).strip()) or "auto" in str(p["name"]).lower():
                    self.log(f"    [{p['i']}] {p['name']} = {p['value']}")
            key = [p for p in props if 13 <= p["i"] <= 24 and LUMETRI_KEYS.match(str(p["name"]).strip())]
            self.result("OK" if len(key) >= 5 else "WARN", "Lumetri values readable",
                        ", ".join(f"{p['name']}={p['value']}" for p in key) or "none of the Basic Correction names found")
        else:
            self.result("WARN", "Lumetri values readable",
                        "no clip in this sequence has Lumetri Color yet - add one to any clip and re-run")
        wp = survey.get("warpProps")
        if wp:
            self.log(f"Warp Stabilizer on '{wp['clip']}' exposes {len(wp['props'])} values:")
            for p in wp["props"]:
                self.log(f"    [{p['i']}] {p['name']} = {p['value']}")
            self.result("OK", "Warp Stabilizer values readable", f"{len(wp['props'])} values")
        else:
            self.result("INFO", "Warp Stabilizer values readable",
                        "no nest has Warp yet - add Warp to one nest and re-run to see its settings")

    def check_uia(self):
        from . import uiinspect
        if not self.windows:
            self.result("SKIP", "Accessibility inspection", "no Premiere window")
            return
        main = self.windows[0]
        self.log("Walking Premiere's accessibility tree (this can take up to a minute)...")
        st = uiinspect.walk_uia(main.hwnd)
        self.report["uia"] = st
        self.log(f"UI Automation: {st['elements']} elements, depth {st['max_depth']}, {st['seconds']} s"
                 + (f", stopped at {st['stopped']}" if st["stopped"] else ""))
        self.log("   control types: " + ", ".join(f"{k}={v}" for k, v in sorted(st["types"].items())))
        for m in st["matches"][:40]:
            self.log(f"   match: {m['type']} name={m['name']!r} class={m['class']!r} rect={m['rect']}")
        autos = [m for m in st["matches"] if m["name"].strip().lower() == "auto"]
        self.result("OK" if autos else "INFO", "Auto button visible to pywinauto (UI Automation)",
                    f"yes, {len(autos)} found" if autos else "no - will use OCR instead")
        w32 = uiinspect.walk_win32(main.hwnd)
        self.report["win32"] = w32
        top = sorted(w32["classes"].items(), key=lambda kv: -kv[1])[:8]
        self.log(f"Win32: {w32['children']} child windows; classes: {top}")
        for m in w32["matches"][:20]:
            self.log(f"   match: class={m['class']!r} text={m['text']!r} rect={m['rect']}")

    def check_ocr(self):
        from . import lumetri_ui, ocr, uiinspect
        from PIL import ImageDraw
        if not self.windows:
            self.result("SKIP", "OCR", "no Premiere window")
            return
        uiinspect.bring_to_front(self.windows[0].hwnd)
        found = None
        for i, w in enumerate(self.windows[:4]):
            img = screen.capture(w.rect)
            img.save(self.folder / f"premiere_window_{i+1}.png")
            t0 = time.time()
            words = ocr.read_words(img, origin=w.rect[:2])
            (self.folder / f"ocr_window_{i+1}.txt").write_text(
                "\n".join(f"{x.left},{x.top} {x.width}x{x.height}  {x.text}   | {x.line}" for x in words),
                encoding="utf-8")
            self.log(f"Window {i+1}: OCR read {len(words)} words in {time.time()-t0:.1f} s")
            for x in words:
                low = x.line.lower()
                if WARP_STATUS.search(x.line) or (x.text.lower() == "input" and "lut" in low):
                    mon = screen.monitor_for(*x.center, self.monitors)
                    self.log(f"   '{x.text}' at {x.center} (monitor {mon.index if mon else '?'}) in line '{x.line[:60]}'")
            if found:
                continue
            t0 = time.time()
            found = lumetri_ui.locate_auto(img, w.rect[:2], words, ocr_reader=ocr.read_words)
            if found:
                mon = screen.monitor_for(*found.click_point, self.monitors)
                where = f"monitor {mon.index}, {mon.scale*100:.0f}% scaling" if mon else "monitor ?"
                self.log(f"   Auto button found in {time.time()-t0:.1f} s at {found.box} -> would click "
                         f"{found.click_point} ({where})")
                self.log(f"   located by: {found.anchor}; Reset button at {found.reset_box}; "
                         f"text read inside buttons: {found.confirmed_text}")
                marked = img.copy()
                d = ImageDraw.Draw(marked)
                ox, oy = w.rect[:2]
                for box, colour in ((found.box, (0, 255, 0)), (found.reset_box, (255, 0, 0))):
                    if box is None:
                        continue
                    d.rectangle((box.left - ox - 3, box.top - oy - 3, box.right - ox + 3, box.bottom - oy + 3),
                                outline=colour, width=3)
                marked.save(self.folder / "auto_button_found.png")
        self.report["auto_button"] = found.__dict__ if found else None
        try:  # can background mode see Premiere through other windows?
            img, origin = screen.capture_window(self.windows[0].hwnd)
            img.save(self.folder / "premiere_window_background_capture.png")
            if screen.looks_blank(img):
                self.result("WARN", "Background mode capture", "blank picture - background mode won't work on this PC")
            else:
                bg = lumetri_ui.locate_auto(img, origin, ocr.read_words(img, origin=origin))
                self.result("OK" if bg else "WARN", "Background mode capture",
                            f"works, Auto found at {bg.click_point}" if bg else
                            "picture OK but Auto not found in it (see premiere_window_background_capture.png)")
        except Exception as e:
            self.result("WARN", "Background mode capture", f"{type(e).__name__}: {e}")
        self.result("OK" if found else "FAIL", "Lumetri 'Auto' button located on screen",
                    f"click point {found.click_point} (green box in auto_button_found.png)" if found else
                    "not found - open the Lumetri Color panel with Basic Correction expanded, select a clip, re-run")
        self.log(f"Screenshots and OCR text saved in {self.folder}")

    # -- run -------------------------------------------------------------
    def run(self):
        self.log(f"Stage 0 diagnostics - {datetime.now():%Y-%m-%d %H:%M:%S}  (read-only, changes nothing)")
        self.step("1. This PC", self.check_pc)
        self.step("2. Premiere Pro", self.check_premiere)
        self.step("3. Bridge panel", self.check_bridge)
        self.step("4-5. Project and active sequence", self.check_project)
        self.step("6. Windows accessibility (pywinauto)", self.check_uia)
        self.step("7. Windows OCR", self.check_ocr)
        self.section("SUMMARY")
        for status, check, detail in self.results:
            self.log(f"{status:5} {check}" + (f" - {detail}" if detail else ""))
        self.report["results"] = self.results
        (self.folder / "report.json").write_text(json.dumps(self.report, indent=2, default=str), encoding="utf-8")
        self.log(f"Full report: {self.folder}")
        return self.folder


def watch_warp(log, stop: threading.Event, seconds: int = 120, interval: float = 1.0) -> Path:
    """Test for Warp completion detection: every second, OCR Premiere's windows for
    Warp's status text and sample Premiere's CPU use. Start it right after applying
    Warp Stabilizer to a nest by hand, and let it run until analysis finishes."""
    from . import ocr
    folder = paths.output_root() / "diagnostics" / ("warpwatch-" + datetime.now().strftime("%Y%m%d-%H%M%S"))
    folder.mkdir(parents=True, exist_ok=True)
    procs = premiere_proc.find_premiere()
    if not procs:
        log("Premiere is not running.")
        return folder
    pid = procs[0].pid
    try:
        bridge = Bridge()
        bridge.hello()
    except Exception as e:
        bridge = None
        log(f"(Bridge not available, watching the screen and CPU only: {e})")
    log(f"Watching Warp status for up to {seconds} s. Keep the Effect Controls panel visible "
        "with the nest selected. Press Stop to end early.")
    t0 = time.time()
    rows = []
    last = None
    while time.time() - t0 < seconds and not stop.is_set():
        tick = time.time()
        wins = premiere_proc.premiere_windows([pid])
        status = []
        for w in wins[:4]:
            try:
                for x in ocr.read_words(screen.capture(w.rect), origin=w.rect[:2]):
                    if WARP_STATUS.search(x.line) and x.line not in status:
                        status.append(x.line)
            except Exception as e:
                status.append(f"<ocr error {e}>")
        cpu = premiere_proc.cpu_percent(pid, interval=0.3)
        probe = ""
        if bridge:
            try:
                sel = bridge.call("AS.warpProbe()", timeout=10).get("selected") or []
                probe = "; ".join(f"{x['clip']}: " + (f"counter={x.get('AnalysisStatusCounter')} "
                                  f"result={x.get('Result')} method={x.get('Method')}" if x["warp"] else "no Warp")
                                  for x in sel) or "nothing selected"
            except Exception as e:
                probe = f"<probe error {e}>"
        elapsed = time.time() - t0
        rows.append({"t": round(elapsed, 1), "cpu": cpu, "status": status, "probe": probe})
        text = " / ".join(status) or "(no Warp status text visible)"
        if text + probe != last or int(elapsed) % 10 == 0:
            log(f"  {elapsed:6.1f}s  CPU {cpu if cpu is None else round(cpu)}%  [{probe}]  {text}")
            last = text + probe
        time.sleep(max(0.0, interval - (time.time() - tick)))
    (folder / "warpwatch.json").write_text(json.dumps(rows, indent=1), encoding="utf-8")
    log(f"Warp watch finished after {time.time()-t0:.0f} s; data saved in {folder}")
    return folder
