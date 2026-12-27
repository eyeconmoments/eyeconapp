"""The Autostage window."""
from __future__ import annotations

import os
import queue
import threading
import tkinter as tk
from datetime import datetime
from tkinter import messagebox, scrolledtext, ttk

from . import paths


class App:
    def __init__(self, root: tk.Tk, dpi_mode: str, auto_refresh: bool = True):
        self.root = root
        self.dpi_mode = dpi_mode
        self.q: queue.Queue = queue.Queue()   # log lines (str) or callables to run on the tk thread
        self.lines: list[str] = []
        self.worker: threading.Thread | None = None
        self.stop = threading.Event()
        self.pause = threading.Event()        # set = paused (takes effect after the current clip)
        self.step_started = {}                # step name -> (time, done) when it started, for time-left
        self.base_title = ""
        self.last_folder = None
        self.choices = []
        self.project = None
        self._bridge = None

        self.base_title = f"Premiere Autostage - {paths.APP_VERSION}"
        root.title(self.base_title)
        self.taskbar = None
        try:   # our own icon on the window, its dialogs and the taskbar button
            from .taskbar import icon_file
            root.iconbitmap(default=str(icon_file()))
        except Exception:
            pass
        self.job_running = False
        root.geometry("980x900")
        root.minsize(720, 650)

        # -- job setup ---------------------------------------------------
        setup = ttk.LabelFrame(root, text="New stage", padding=8)
        setup.pack(fill="x", padx=8, pady=(8, 4))
        self.where = tk.StringVar(value="new")
        ttk.Label(setup, text="Where:").grid(row=0, column=0, sticky="w", pady=(0, 6))
        where = ttk.Frame(setup)
        where.grid(row=0, column=1, sticky="w", pady=(0, 6))
        ttk.Radiobutton(where, text="Make a new stage (copy), then do all of it", value="new",
                        variable=self.where, command=self.on_where).pack(side="left", padx=(0, 16))
        ttk.Radiobutton(where, text="Continue on the sequence open now, from the playhead (no copy)",
                        value="continue", variable=self.where, command=self.on_where).pack(side="left")
        ttk.Label(setup, text="Copy from:").grid(row=1, column=0, sticky="w")
        self.source_var = tk.StringVar()
        self.source_box = ttk.Combobox(setup, textvariable=self.source_var, state="readonly", width=70)
        self.source_box.grid(row=1, column=1, sticky="we", padx=6)
        self.source_box.bind("<<ComboboxSelected>>", lambda e: self.on_source())
        self.btn_refresh = ttk.Button(setup, text="Refresh from Premiere", command=self.refresh)
        self.btn_refresh.grid(row=1, column=2)
        ttk.Label(setup, text="New name:").grid(row=2, column=0, sticky="w", pady=(6, 0))
        self.name_var = tk.StringVar()
        self.name_entry = ttk.Entry(setup, textvariable=self.name_var, width=72)
        self.name_entry.grid(row=2, column=1, sticky="we", padx=6, pady=(6, 0))
        self.mode = tk.StringVar(value="both")
        modes = ttk.Frame(setup)
        modes.grid(row=3, column=1, sticky="w", pady=(6, 0))
        ttk.Label(setup, text="Do:").grid(row=3, column=0, sticky="w", pady=(6, 0))
        for value, text in (("both", "Colour + Warp"), ("colour", "Colour only"), ("warp", "Warp only")):
            ttk.Radiobutton(modes, text=text, value=value, variable=self.mode).pack(side="left", padx=(0, 12))
        test = ttk.Frame(setup)
        test.grid(row=4, column=1, sticky="w", pady=(6, 0))
        ttk.Label(test, text="Test: only the first").pack(side="left")
        self.max_var = tk.StringVar(value="")
        ttk.Entry(test, textvariable=self.max_var, width=6).pack(side="left", padx=4)
        ttk.Label(test, text="clips  (leave empty for all)").pack(side="left")
        self.background = tk.BooleanVar(value=False)
        ttk.Checkbutton(setup, variable=self.background,
                        text="Background mode (experimental): click Auto without moving your mouse, "
                             "so you can use other programs. Premiere must not be minimised."
                        ).grid(row=5, column=1, sticky="w", pady=(6, 0))
        self.render_var = tk.BooleanVar(value=True)
        ttk.Checkbutton(setup, variable=self.render_var,
                        text="Render In to Out when finished (marks In at the start and Out at the end "
                             "of the whole sequence first). Skipped if you press Stop."
                        ).grid(row=6, column=1, sticky="w", pady=(6, 0))
        setup.columnconfigure(1, weight=1)

        # -- start / stop / progress --------------------------------------
        run = ttk.Frame(root, padding=(8, 4))
        run.pack(fill="x")
        self.btn_start = ttk.Button(run, text="Start", command=self.start_job)
        self.btn_pause = ttk.Button(run, text="Pause", command=self.toggle_pause, state="disabled")
        self.btn_stop = ttk.Button(run, text="Stop", command=self.request_stop, state="disabled")
        self.btn_start.pack(side="left")
        self.btn_pause.pack(side="left", padx=(6, 0))
        self.btn_stop.pack(side="left", padx=6)
        self.btn_resume = ttk.Button(run, text="Resume where it stopped", command=self.resume_job, state="disabled")
        self.btn_resume.pack(side="left", padx=(12, 0))
        self.btn_sweep = ttk.Button(run, text="Final sweep (colour + Warp)", command=self.final_sweep)
        self.btn_sweep.pack(side="left", padx=6)
        self.btn_colour = ttk.Button(run, text="Check colour", command=self.check_colour)
        self.btn_colour.pack(side="left", padx=(0, 6))
        self.btn_check = ttk.Button(run, text="Check Warp analysis", command=self.check_warp)
        self.btn_check.pack(side="left")
        self.status = tk.StringVar(value="Starting...")
        ttk.Label(run, textvariable=self.status).pack(side="left", padx=10)

        prog = ttk.Frame(root, padding=(8, 0))
        prog.pack(fill="x")
        style = ttk.Style(root)
        style.configure("Big.Horizontal.TProgressbar", thickness=22)
        self.bar = ttk.Progressbar(prog, mode="determinate", style="Big.Horizontal.TProgressbar")
        self.bar.pack(fill="x")
        self.progress_text = tk.StringVar(value="")
        ttk.Label(prog, textvariable=self.progress_text, font=("Segoe UI", 10, "bold")).pack(anchor="w", pady=(2, 0))

        # -- tools (placed above log so they're always visible) ---------------
        tools = ttk.Frame(root, padding=(8, 2, 8, 2))
        tools.pack(fill="x")
        self.btn_install = ttk.Button(tools, text="Install Premiere panel", command=self.install_panel)
        self.btn_diag = ttk.Button(tools, text="Run diagnostics", command=self.run_diag)
        self.btn_warp = ttk.Button(tools, text="Watch Warp status (3 min)", command=self.run_warp)
        self.btn_calibrate = ttk.Button(tools, text="Calibrate Auto button", command=self.calibrate_auto)
        self.btn_debug = ttk.Button(tools, text="Save debug report", command=self.save_debug_report)
        self.btn_dup = ttk.Button(tools, text="Find duplicate Lumetri", command=self.find_duplicate_lumetri)
        for b in (self.btn_install, self.btn_diag, self.btn_warp, self.btn_calibrate, self.btn_debug, self.btn_dup):
            b.pack(side="left", padx=(0, 6))
        ttk.Button(tools, text="Open report folder", command=self.open_folder).pack(side="right")
        ttk.Button(tools, text="Check for updates", command=lambda: self.check_updates(quiet=False)).pack(side="right", padx=(0, 6))
        ttk.Button(tools, text="Copy log", command=self.copy_log).pack(side="right", padx=6)
        ttk.Button(tools, text="Install on this PC + shortcuts", command=self.install_here).pack(side="right")

        # -- log -----------------------------------------------------------
        self.text = scrolledtext.ScrolledText(root, wrap="none", font=("Consolas", 9))
        self.text.pack(fill="both", expand=True, padx=8, pady=(4, 4))
        self.text.configure(state="disabled")

        # -- settings (scrollable so they never overflow) ------------------
        _sc_outer = ttk.Frame(root)
        _sc_outer.pack(fill="x", padx=0, pady=0)
        _sc_canvas = tk.Canvas(_sc_outer, height=185, highlightthickness=0)
        _sc_scroll = ttk.Scrollbar(_sc_outer, orient="vertical", command=_sc_canvas.yview)
        _sc_canvas.configure(yscrollcommand=_sc_scroll.set)
        _sc_scroll.pack(side="right", fill="y")
        _sc_canvas.pack(side="left", fill="both", expand=True)
        _sc_inner = ttk.Frame(_sc_canvas)
        _sc_canvas.create_window((0, 0), window=_sc_inner, anchor="nw", tags="inner")

        def _sc_on_configure(e):
            _sc_canvas.configure(scrollregion=_sc_canvas.bbox("all"))
        def _sc_on_width(e):
            _sc_canvas.itemconfigure("inner", width=e.width)
        _sc_inner.bind("<Configure>", _sc_on_configure)
        _sc_canvas.bind("<Configure>", _sc_on_width)

        def _sc_on_wheel(e):
            _sc_canvas.yview_scroll(int(-1 * (e.delta / 120)), "units")
        _sc_canvas.bind("<MouseWheel>", _sc_on_wheel)
        _sc_inner.bind("<MouseWheel>", _sc_on_wheel)

        # -- skip settings -----------------------------------------------
        skip_frame = ttk.LabelFrame(_sc_inner, text="Skip (don't colour)", padding=8)
        skip_frame.pack(fill="x", padx=8, pady=(4, 2))
        ttk.Label(skip_frame, text="Filename keywords:").grid(row=0, column=0, sticky="w")
        self.skip_kw_var = tk.StringVar()
        ttk.Entry(skip_frame, textvariable=self.skip_kw_var, width=60).grid(
            row=0, column=1, sticky="we", padx=6)
        ttk.Label(skip_frame, text="comma-separated, e.g. logo,title,lyrics", foreground="#888").grid(
            row=0, column=2, sticky="w")
        ttk.Label(skip_frame, text="Label colour:").grid(row=1, column=0, sticky="w", pady=(4, 0))
        self.skip_label_var = tk.StringVar(value="")
        from .classify import PREMIERE_LABEL_NAMES
        label_choices = ["(none)"] + [v for k, v in sorted(PREMIERE_LABEL_NAMES.items()) if k]
        self.skip_label_box = ttk.Combobox(skip_frame, textvariable=self.skip_label_var,
                                           values=label_choices, state="readonly", width=18)
        self.skip_label_box.grid(row=1, column=1, sticky="w", padx=6, pady=(4, 0))
        skip_frame.columnconfigure(1, weight=1)
        self._load_skip_settings()

        # -- email notifications ------------------------------------------
        email_frame = ttk.LabelFrame(_sc_inner, text="Email summary (optional)", padding=8)
        email_frame.pack(fill="x", padx=8, pady=(2, 2))
        ttk.Label(email_frame, text="Send summary to:").grid(row=0, column=0, sticky="w")
        self.notify_email_var = tk.StringVar()
        ttk.Entry(email_frame, textvariable=self.notify_email_var, width=40).grid(
            row=0, column=1, sticky="we", padx=6)
        ttk.Label(email_frame,
                  text="email is sent after every run; leave blank to disable",
                  foreground="#888").grid(row=0, column=2, sticky="w")
        ttk.Label(email_frame, text="From (Gmail):").grid(row=1, column=0, sticky="w", pady=(4, 0))
        self.smtp_user_var = tk.StringVar()
        ttk.Entry(email_frame, textvariable=self.smtp_user_var, width=40).grid(
            row=1, column=1, sticky="we", padx=6, pady=(4, 0))
        ttk.Label(email_frame, text="App Password:").grid(row=2, column=0, sticky="w", pady=(4, 0))
        self.smtp_password_var = tk.StringVar()
        ttk.Entry(email_frame, textvariable=self.smtp_password_var, show="*", width=24).grid(
            row=2, column=1, sticky="w", padx=6, pady=(4, 0))
        ttk.Label(email_frame,
                  text="use a Gmail App Password — myaccount.google.com > Security > App passwords",
                  foreground="#888").grid(row=2, column=2, sticky="w")
        email_frame.columnconfigure(1, weight=1)
        self._load_email_settings()

        # -- live status push ----------------------------------------------
        status_frame = ttk.LabelFrame(_sc_inner, text="Live status (optional — sends run progress to the Eyecon app)", padding=8)
        status_frame.pack(fill="x", padx=8, pady=(2, 4))
        ttk.Label(status_frame, text="Status URL:").grid(row=0, column=0, sticky="w")
        self.status_push_url_var = tk.StringVar()
        ttk.Entry(status_frame, textvariable=self.status_push_url_var, width=60).grid(
            row=0, column=1, sticky="we", padx=6)
        ttk.Label(status_frame,
                  text="https://eyeconapp.netlify.app/.netlify/functions/autostage-status",
                  foreground="#888").grid(row=0, column=2, sticky="w")
        ttk.Label(status_frame, text="Write token:").grid(row=1, column=0, sticky="w", pady=(4, 0))
        self.status_push_token_var = tk.StringVar()
        ttk.Entry(status_frame, textvariable=self.status_push_token_var, show="*", width=36).grid(
            row=1, column=1, sticky="w", padx=6, pady=(4, 0))
        ttk.Label(status_frame,
                  text="set AUTOSTAGE_WRITE_TOKEN in Netlify env vars — use the same value here",
                  foreground="#888").grid(row=1, column=2, sticky="w", pady=(4, 0))
        status_frame.columnconfigure(1, weight=1)
        self._load_status_push_settings()

        self.busy_buttons = (self.btn_start, self.btn_refresh, self.btn_install, self.btn_diag, self.btn_warp,
                             self.btn_check, self.btn_sweep, self.btn_colour, self.btn_calibrate, self.btn_dup)
        self.resume_ok = False
        self.update_resume_button(announce=True)
        root.after(100, self.pump)
        root.after(400, self.init_taskbar)
        root.protocol("WM_DELETE_WINDOW", self.on_close)
        if auto_refresh:
            root.after(300, self.refresh)
            root.after(1500, self.check_updates)
            root.after(2500, self.offer_install)
            root.after(3500, self.check_panel_update)

    # -- thread plumbing (worker threads never touch tk directly) -----------
    def log(self, line: str):
        self.q.put(line)

    def ui(self, fn):
        self.q.put(fn)

    def progress(self, step: str, done: int, total: int, item: str = ""):
        import time as _t
        now = _t.time()
        if step not in self.step_started or done < self.step_started[step][1]:
            self.step_started[step] = (now, done)

        def apply():
            pct = int(100 * done / total) if total else 0
            self.bar.configure(maximum=max(total, 1), value=done)
            started, done0 = self.step_started[step]
            elapsed = now - started
            text = f"{step}:  {done} of {total}  ({pct}%)" if total > 1 else step
            if total > 1:
                text += f"   elapsed {_hms(elapsed)}"
                if done - done0 >= 3 and done < total:
                    left = elapsed / (done - done0) * (total - done)
                    text += f"   about {_hms(left)} left"
            if item:
                text += f"   -   {item}"
            if self.pause.is_set():
                text = "PAUSED   " + text
            self.progress_text.set(text)
            if self.taskbar:
                self.taskbar.progress(done, total, paused=self.pause.is_set())
            self.root.title(f"{pct}% {step} - {self.base_title}" if total > 1 else self.base_title)
        self.ui(apply)

    def pump(self):
        try:
            while True:
                item = self.q.get_nowait()
                if callable(item):
                    try:
                        item()
                    except Exception as e:   # one failing UI update must never stop the window updating
                        item = f"(window error: {type(e).__name__}: {e})"
                    else:
                        continue
                self.lines.append(item)
                self.text.configure(state="normal")
                self.text.insert("end", item + "\n")
                self.text.see("end")
                self.text.configure(state="disabled")
        except queue.Empty:
            pass
        busy = self.worker is not None and self.worker.is_alive()
        for b in self.busy_buttons:
            b.configure(state="disabled" if busy else "normal")
        self.btn_stop.configure(state="normal" if busy else "disabled")
        self.btn_resume.configure(state="normal" if self.resume_ok and not busy else "disabled")
        self.btn_pause.configure(state="normal" if busy and self.job_running else "disabled")
        self.root.after(100, self.pump)

    def start(self, label: str, fn, clear=True):
        if self.worker and self.worker.is_alive():
            return
        self.stop.clear()
        self.pause.clear()
        self.btn_pause.configure(text="Pause")
        if clear:
            self.lines.clear()
            self.text.configure(state="normal")
            self.text.delete("1.0", "end")
            self.text.configure(state="disabled")
        self.status.set(label + "...")

        def body():
            try:
                fn()
            except Exception as e:
                self.log(f"ERROR: {type(e).__name__}: {e}")
                self.ui(lambda: self.status.set(label + " failed - see log."))
            finally:
                self.ui(self.save_log)

        self.worker = threading.Thread(target=body, daemon=True)
        self.worker.start()

    def save_log(self):
        if self.last_folder:
            try:
                (self.last_folder / "log.txt").write_text("\n".join(self.lines), encoding="utf-8")
            except OSError:
                pass

    @property
    def bridge(self):
        if self._bridge is None:
            from .bridge import Bridge
            self._bridge = Bridge()
        return self._bridge

    # -- project / picker ------------------------------------------------------
    def refresh(self):
        from .job import PreflightError, preflight, stage_choices

        def go():
            self.last_folder = None
            try:
                info = preflight(self.bridge)
            except PreflightError as e:
                self.log(f"WARNING: {e}")
                self.ui(lambda m=str(e): (self.status.set("Not ready - see the warning."),
                                              messagebox.showwarning("Autostage", m)))
                return
            choices = stage_choices(info.sequences)
            self.log(f"Premiere {info.premiere_version}, project: {info.path}")
            self.log(f"{len(info.sequences)} sequences, {len(choices)} with 'Stage <number>' in the name.")

            def apply():
                self.project, self.choices = info, choices
                self.source_box["values"] = [c.label for c in choices]
                if choices:
                    self.source_box.current(0)
                    self.on_source()
                    top = [c for c in choices if c.number == choices[0].number]
                    if len(top) > 1:
                        self.status.set(f"{len(top)} sequences are Stage {choices[0].number} - "
                                        "check 'Copy from' is the right film.")
                    else:
                        self.status.set("Ready. Check the names, then press Start.")
                else:
                    self.name_var.set("")
                    self.status.set("No sequence has 'Stage <number>' in its name.")
            self.ui(apply)

        self.start("Reading project", go)

    def on_where(self):
        state = "disabled" if self.where.get() == "continue" else "readonly"
        self.source_box.configure(state=state)
        self.name_entry.configure(state="disabled" if state == "disabled" else "normal")

    def start_continue(self, mode, max_clips, background):
        """Work on the open sequence from its playhead. Confirms first."""
        from .bridge import BridgeError, JsxError
        from .diagnostics import timecode
        from . import stages
        try:
            info = self.bridge.call("AS.activeInfo()", timeout=20)
        except (BridgeError, JsxError) as e:
            messagebox.showwarning("Autostage", str(e))
            return None
        if not info:
            messagebox.showwarning("Autostage", "No sequence is open in Premiere's timeline.")
            return None
        warn = ""
        st = stages.parse(info["name"])
        top = max((c.number for c in self.choices), default=None)
        if not st:
            warn = "\n\nWARNING: this sequence has no 'Stage <number>' in its name."
        elif top is not None and st.number < top:
            warn = (f"\n\nWARNING: this is Stage {st.number}, but the project has a Stage {top}. "
                    "Is this your backup? Only continue if you're sure.")
        tc = timecode(info["playhead"] - (info.get("zeroPoint") or 0), info.get("fps"))
        verb = dict(both="colour and stabilise", colour="colour", warp="stabilise")[mode]
        if not messagebox.askyesno(
                "Autostage",
                f"{verb.capitalize()} the clips of\n'{info['name']}'\n(the sequence open now)\n\n"
                f"starting from the clip under the playhead at {tc}, to the end,\nthen save the project?"
                "\n\nNo new stage is made: this changes this sequence." + warn
                + (f"\n\nTEST: only the first {max_clips} clips." if max_clips else "")
                + ("\n\nBackground mode: don't minimise Premiere." if background else
                   "\n\nDon't touch the mouse while it runs. Press Pause first if you need it."),
                icon="warning" if warn else "question"):
            return None
        return info

    def on_source(self):
        i = self.source_box.current()
        if 0 <= i < len(self.choices):
            self.name_var.set(self.choices[i].suggested)

    # -- the job -------------------------------------------------------------
    def start_job(self):
        from .job import name_problem
        continuing = self.where.get() == "continue"
        raw = self.max_var.get().strip()
        if raw and not raw.isdigit():
            messagebox.showwarning("Autostage", "'Only the first ... clips' must be a number, or empty for all.")
            return
        if continuing:
            mode, max_clips, background = self.mode.get(), int(raw or 0), self.background.get()
            cont = self.start_continue(mode, max_clips, background)
            if not cont:
                return
            source, new_name = None, None
            self._run_job(mode, max_clips, background, source, new_name, cont)
            return
        i = self.source_box.current()
        if not self.project or not (0 <= i < len(self.choices)):
            messagebox.showwarning("Autostage", "Press 'Refresh from Premiere' and pick the sequence to copy.")
            return
        source = self.choices[i]
        new_name = self.name_var.get()
        problem = name_problem(new_name, self.project.sequences)
        if problem:
            messagebox.showwarning("Autostage", problem)
            return
        mode = self.mode.get()
        max_clips = int(raw or 0)
        background = self.background.get()
        if not messagebox.askyesno(
                "Autostage",
                f"Copy  '{source.name}'\nto a new sequence  '{new_name}'\n\n"
                f"then {dict(both='colour and stabilise', colour='colour', warp='stabilise')[mode]} the copy "
                "and save the project?\n\nThe original stays untouched."
                + (f"\n\nTEST: only the first {max_clips} clips." if max_clips else "")
                + ("\n\nBackground mode: you can use other programs, but don't minimise Premiere "
                   "or close its Lumetri Color panel." if background else
                   "\n\nDon't touch the mouse while it runs. Press Pause first if you need it.")):
            return
        self._run_job(mode, max_clips, background, source, new_name, None)

    def _run_job(self, mode, max_clips, background, source, new_name, cont):
        from .job import Job, format_summary
        skip_kws, skip_label_code = self._current_skip_settings()

        def go():
            folder = paths.output_root() / "runs" / datetime.now().strftime("%Y%m%d-%H%M%S")
            folder.mkdir(parents=True, exist_ok=True)
            self.last_folder = folder
            self.log(f"Run started {datetime.now():%Y-%m-%d %H:%M:%S}  ({paths.APP_VERSION})")
            if skip_kws:
                self.log(f"Skip keywords: {', '.join(skip_kws)}")
            if skip_label_code is not None:
                from .classify import PREMIERE_LABEL_NAMES
                self.log(f"Skip label colour: {PREMIERE_LABEL_NAMES.get(skip_label_code, skip_label_code)}")
            from .job import PreflightError, preflight
            try:
                preflight(self.bridge, self.log)
            except PreflightError as e:
                self.log(f"WARNING: {e}")
                self.ui(lambda m=str(e): messagebox.showwarning("Autostage", m))
                return
            job = Job(self.bridge, self.log, self.progress, self.stop, source, new_name,
                      do_colour=mode in ("both", "colour"), do_warp=mode in ("both", "warp"),
                      max_clips=max_clips, pause=self.pause, background=background, continue_from=cont,
                      do_render=self.render_var.get(),
                      skip_keywords=skip_kws, skip_label_code=skip_label_code)
            self.job_running = True
            try:
                summary = job.run()
            finally:
                self.job_running = False
                self.ui(lambda: self.root.title(self.base_title))
            for line in format_summary(summary):
                self.log(line)
            self.ui(lambda: self.status.set("Finished." if not summary.errors else "Finished with problems - see log."))
            self.ui(lambda: self.job_finished(bool(summary.errors or summary.colour_failed or summary.warp_failed)))
            self.ui(self.refresh_quietly)
            self.ui(self.update_resume_button)

        self.start("Running", go)

    # -- resume after a crash / Warp check ---------------------------------------
    def update_resume_button(self, announce: bool = False):
        from . import resume
        st = resume.load()
        ok = self.resume_ok = resume.resumable(st)
        if ok and announce:
            self.log("The last run didn't finish: " + resume.describe(st))
            self.log("   If Premiere crashed: reopen the project, then press 'Resume where it stopped'.")

    def resume_job(self):
        from . import resume
        st = resume.load()
        if not resume.resumable(st):
            self.update_resume_button()
            return
        if not messagebox.askyesno(
                "Autostage",
                "Carry on the last run?\n\n" + resume.describe(st).replace("  [", "\n[") +
                "\n\nIt picks up from the project's last save, so a few clips may be done again."
                "\nMake sure the right project is open in Premiere."
                + ("" if st.get("background") else
                   "\n\nDon't touch the mouse while it runs. Press Pause first if you need it.")):
            return
        self._run_job_with(dict(resume=st, background=bool(st.get("background"))), "Resuming")

    def check_warp(self):
        if not messagebox.askyesno(
                "Autostage",
                "Check every nest on the sequence open in Premiere now?\n\n"
                "It lists the nests whose Warp Stabilizer isn't analysed (or that have no Warp), "
                "then asks you before redoing any of them."):
            return
        self._run_job_with(dict(check=True), "Checking Warp")

    def final_sweep(self):
        if not messagebox.askyesno(
                "Autostage",
                "Final sweep of the sequence open in Premiere now?\n\n"
                "It checks every clip on every track (V1, V2, V3...) has Auto colour, and every nest "
                "has an analysed Warp. It lists what's missing in the log, then asks you before fixing it."):
            return
        self._run_job_with(dict(sweep=True), "Final sweep")

    def check_colour(self):
        if not messagebox.askyesno(
                "Autostage",
                "Check colour on the sequence open in Premiere now?\n\n"
                "It lists the clips that have no Lumetri Color at all (titles, graphics and adjustment "
                "layers are left out), then asks you before colouring them."):
            return
        self._run_job_with(dict(colour_check=True), "Checking colour")

    def find_duplicate_lumetri(self):
        from .bridge import BridgeError
        from . import paths

        def go():
            self.log("Scanning for clips with more than one Lumetri Color effect...")
            try:
                seq = self.bridge.call("AS.projectState()")
                seq_id = seq.get("activeId") if seq else None
                if not seq_id:
                    self.log("   No active sequence.")
                    return
                dups = self.bridge.call(f"AS.duplicateLumetriReport({repr(seq_id)})", timeout=120)
            except BridgeError as e:
                self.log(f"   Bridge error: {e}")
                return
            if not dups:
                self.log("   No clips with duplicate Lumetri found.")
                return
            self.log(f"   Found {len(dups)} clip(s) with duplicate Lumetri:")
            safe_to_remove = []
            for d in dups:
                tc = f"V{d['track']} {d['start']:.3f}s"
                extras_info = ", ".join(
                    f"#{e['index']} {'(all default — safe to remove)' if e['allDefault'] else '(has values — keep)'}"
                    for e in d.get("extras", [])
                )
                self.log(f"      {tc}  {d['name']}  ({d['count']} Lumetri) — extras: {extras_info}")
                for e in d.get("extras", []):
                    if e["allDefault"]:
                        safe_to_remove.append((d, e["index"]))
            if not safe_to_remove:
                self.log("   None of the extras are safe to auto-remove (all have values set).")
                return
            msg = (f"{len(safe_to_remove)} extra Lumetri effect(s) on {len(dups)} clip(s) have all-default "
                   f"values and appear to be accidental duplicates.\n\nRemove them now?")
            if not self.ask_from_worker(msg):
                self.log("   Removal cancelled.")
                return
            removed = 0
            for d, idx in safe_to_remove:
                try:
                    r = self.bridge.call(
                        f"AS.removeDuplicateLumetri({repr(seq_id)},{d['track']},{d['clipIndex']},"
                        f"{repr(d['name'])},{d['start']:.6f},[{idx}])", timeout=30)
                    removed += r.get("removed", 0)
                except BridgeError as e:
                    self.log(f"   Could not remove from {d['name']}: {e}")
            self.log(f"   Removed {removed} duplicate(s).")
        self.start("Duplicate Lumetri check", go, clear=False)

    def ask_from_worker(self, message: str) -> bool:
        done, answer = threading.Event(), []

        def q():
            answer.append(messagebox.askyesno("Autostage", message))
            done.set()
        self.ui(q)
        while not done.wait(0.2):
            if self.stop.is_set():
                return False
        return bool(answer and answer[0])

    def _run_job_with(self, opts: dict, label: str):
        from .job import Job, format_summary
        skip_kws, skip_label_code = self._current_skip_settings()
        self._save_email_settings()
        self._save_status_push_settings()

        def go():
            folder = paths.output_root() / "runs" / datetime.now().strftime("%Y%m%d-%H%M%S")
            folder.mkdir(parents=True, exist_ok=True)
            self.last_folder = folder
            self.log(f"{label} {datetime.now():%Y-%m-%d %H:%M:%S}  ({paths.APP_VERSION})")
            from .job import PreflightError, preflight
            try:
                preflight(self.bridge, self.log)
            except PreflightError as e:
                self.log(f"WARNING: {e}")
                self.ui(lambda m=str(e): messagebox.showwarning("Autostage", m))
                return
            job = Job(self.bridge, self.log, self.progress, self.stop, None, None,
                      do_colour=False, do_warp=False, pause=self.pause,
                      background=opts.get("background", self.background.get()), resume=opts.get("resume"),
                      skip_keywords=skip_kws, skip_label_code=skip_label_code)
            self.job_running = True
            try:
                if opts.get("sweep"):
                    summary = job.final_sweep(self.ask_from_worker)
                elif opts.get("colour_check"):
                    summary = job.check_colour(self.ask_from_worker)
                elif opts.get("check"):
                    summary = job.check_warp(self.ask_from_worker)
                else:
                    summary = job.run()
            finally:
                self.job_running = False
                self.ui(lambda: self.root.title(self.base_title))
            if summary is not None and (summary.stabilised or summary.warp_failed or summary.coloured
                                        or summary.errors or summary.rendered or summary.sweep
                                        or opts.get("resume")):
                for line in format_summary(summary):
                    self.log(line)
            self.ui(lambda: self.status.set(f"{label}: finished."))
            self.ui(lambda: self.job_finished(bool(summary and (summary.errors or summary.colour_failed
                                                                 or summary.warp_failed))))
            self.ui(self.update_resume_button)

        self.start(label, go)

    def refresh_quietly(self):
        """After a run, reload the picker without clearing the log."""
        from .job import preflight, stage_choices
        try:
            info = preflight(self.bridge)
        except Exception:
            return
        self.project, self.choices = info, stage_choices(info.sequences)
        self.source_box["values"] = [c.label for c in self.choices]
        if self.choices:
            self.source_box.current(0)
            self.on_source()

    def toggle_pause(self):
        if self.pause.is_set():
            self.pause.clear()
            self.btn_pause.configure(text="Pause")
            self.status.set("Resumed.")
        else:
            self.pause.set()
            self.btn_pause.configure(text="Resume")
            self.status.set("Pausing after the current clip... (you can use the mouse once it says Paused)")

    def request_stop(self):
        self.pause.clear()
        self.stop.set()
        self.status.set("Stopping after the current clip...")

    # -- updates ---------------------------------------------------------------
    def check_updates(self, quiet: bool = True):
        from . import updater
        updater.cleanup_old()

        def go():
            try:
                info = updater.check()
            except Exception as e:
                self.log(f"(update check failed: {type(e).__name__}: {e})")
                if not quiet:
                    self.ui(lambda m=str(e): messagebox.showwarning("Autostage", f"Couldn't check for updates: {m}"))
                return
            if not info:
                if not quiet:
                    self.ui(lambda: messagebox.showinfo("Autostage", "You have the latest version."))
                return
            self.ui(lambda: self.offer_update(info))
        threading.Thread(target=go, daemon=True).start()

    def offer_update(self, info: dict):
        from . import updater
        if self.worker and self.worker.is_alive():
            # Busy (reading the project, or a run): ask again once it's free. Never interrupts a run.
            self.root.after(3000, lambda: self.offer_update(info))
            return
        if not messagebox.askyesno(
                "Autostage update",
                f"A newer version is available (build {info.get('build')}, you have build "
                f"{updater.current_build()}).\n\nWhat's new: {info.get('notes', '')}\n\nUpdate now? "
                "The tool will restart."):
            return

        def go():
            try:
                updater.install(info, self.log)
            except Exception as e:
                self.log(f"Update failed: {e}")
                self.ui(lambda m=str(e): messagebox.showwarning("Autostage", f"Update failed: {m}"))
                return
            self.ui(self.root.destroy)
        self.start("Updating", go)

    # -- tools -----------------------------------------------------------------
    def install_panel(self):
        from . import panel_install

        def go():
            self.last_folder = None
            for line in panel_install.install():
                self.log(line)
        self.start("Installing panel", go)

    def run_diag(self):
        from .diagnostics import Diagnostics

        def go():
            self.log(f"(DPI awareness: {self.dpi_mode})")
            d = Diagnostics(self.log, self.stop)
            self.last_folder = d.folder
            d.run()
            self.ui(lambda: self.status.set("Diagnostics finished."))
            self.ui(lambda: (self.root.lift(), self.root.focus_force()))
        self.start("Diagnostics", go)

    def run_warp(self):
        from .diagnostics import watch_warp

        def go():
            self.last_folder = watch_warp(self.log, self.stop, seconds=180)
            self.ui(lambda: self.status.set("Warp watch finished."))
        self.start("Warp watch", go)

    def copy_log(self):
        self.root.clipboard_clear()
        self.root.clipboard_append("\n".join(self.lines))
        self.status.set("Log copied - paste it into the chat.")

    # -- email settings ------------------------------------------------------
    def _load_email_settings(self):
        from . import settings
        s = settings.load()
        self.notify_email_var.set(s.get("notify_email", ""))
        self.smtp_user_var.set(s.get("smtp_user", ""))
        self.smtp_password_var.set(s.get("smtp_password", ""))

    def _save_email_settings(self):
        from . import settings
        settings.save({
            "notify_email": self.notify_email_var.get().strip(),
            "smtp_user": self.smtp_user_var.get().strip(),
            "smtp_password": self.smtp_password_var.get(),
        })

    # -- live status push settings -------------------------------------------
    def _load_status_push_settings(self):
        from . import settings
        s = settings.load()
        self.status_push_url_var.set(s.get("status_push_url", ""))
        self.status_push_token_var.set(s.get("status_push_token", ""))

    def _save_status_push_settings(self):
        from . import settings
        settings.save({
            "status_push_url": self.status_push_url_var.get().strip(),
            "status_push_token": self.status_push_token_var.get().strip(),
        })

    # -- skip settings -------------------------------------------------------
    def _load_skip_settings(self):
        from . import settings
        s = settings.load()
        self.skip_kw_var.set(s.get("skip_keywords", ""))
        label = s.get("skip_label_colour", "")
        self.skip_label_var.set(label if label else "(none)")

    def _save_skip_settings(self):
        from . import settings
        kw = self.skip_kw_var.get().strip()
        label = self.skip_label_var.get()
        if label == "(none)":
            label = ""
        settings.save({"skip_keywords": kw, "skip_label_colour": label})

    def _current_skip_settings(self) -> tuple[list[str], int | None]:
        from .classify import parse_skip_keywords, label_code_for
        self._save_skip_settings()
        kws = parse_skip_keywords(self.skip_kw_var.get())
        label = self.skip_label_var.get()
        if label == "(none)":
            label = ""
        code = label_code_for(label)
        return kws, code

    # -- calibration ---------------------------------------------------------
    def calibrate_auto(self):
        """Watch for a triple-click on the Auto button, record its position."""
        if not messagebox.askyesno(
                "Calibrate Auto button",
                "This records where the Auto button is on your screen.\n\n"
                "Steps:\n"
                "1. Click OK here.\n"
                "2. Switch to Premiere and triple-click the Auto button "
                "(three clicks in a row on the same button).\n"
                "3. You'll hear two beeps when the position is saved.\n\n"
                "Note: triple-clicking Auto will re-apply the correction three times on "
                "whatever clip is selected — the final result is the same as one click.\n\n"
                "After calibrating, the tool will use this position first and fall back "
                "to it if the automatic search fails.\n\n"
                "Ready to start?"):
            return

        def go():
            import time
            try:
                import win32api
                import winsound
            except ImportError:
                self.log("Calibration requires pywin32 (not available).")
                return

            def beep_ok():
                try:
                    winsound.Beep(900, 120)
                    time.sleep(0.08)
                    winsound.Beep(1200, 180)
                except Exception:
                    pass

            def beep_fail():
                try:
                    winsound.Beep(350, 500)
                except Exception:
                    pass

            self.log("Calibration: triple-click the Auto button in Premiere "
                     "(you have 30 seconds)...")
            # Prime: consume any residual press from the OK dialog click.
            win32api.GetAsyncKeyState(0x01)
            t0 = time.time()
            # Track timestamps of each detected click.
            click_times: list[float] = []
            cx = cy = None
            while time.time() - t0 < 30:
                time.sleep(0.02)   # 20 ms poll — fast enough to catch rapid triple-clicks
                if win32api.GetAsyncKeyState(0x01) & 1:   # was pressed since last call
                    now = time.time()
                    px, py = win32api.GetCursorPos()
                    click_times.append(now)
                    # Discard clicks older than 1.5 s (not part of this triple-click)
                    click_times = [t for t in click_times if now - t <= 1.5]
                    if len(click_times) >= 3:
                        cx, cy = px, py
                        break
            if cx is None:
                self.log("   Calibration timed out (30 s). Triple-click the Auto button "
                         "within 1.5 seconds next time.")
                beep_fail()
                return
            # Capture a reference patch; if that fails, save coords only (still useful).
            from . import calibration
            patch = None
            try:
                from . import screen
                pad = 20
                patch = screen.capture((cx - pad, cy - pad, cx + pad + 1, cy + pad + 1))
            except Exception as e:
                self.log(f"   (couldn't capture reference patch: {e} — saving coordinates only)")
            try:
                calibration.save_calib(cx, cy, patch)
                has_patch = "with reference image" if patch else "coordinates only"
                self.log(f"   Calibration saved ({has_patch}): Auto button at screen ({cx}, {cy}). "
                         "The tool will use this position as the first search step.")
                beep_ok()
            except Exception as e:
                import traceback
                self.log(f"   Calibration failed to save: {e}")
                self.log(f"   Detail: {traceback.format_exc().splitlines()[-1]}")
                beep_fail()

        self.start("Calibrating", go, clear=False)

    # -- debug report -------------------------------------------------------
    def save_debug_report(self):
        from .debug_bundle import save_bundle
        premiere_ver = None
        if self.project:
            premiere_ver = getattr(self.project, "premiere_version", None)
        try:
            dest = save_bundle(self.lines, self.last_folder, premiere_version=premiere_ver)
            self.status.set("Debug report saved.")
            import os
            os.startfile(str(dest.parent))  # noqa: S606
            messagebox.showinfo("Debug report saved",
                                f"Saved to:\n{dest}\n\nThe folder opened in Explorer.")
        except Exception as e:
            messagebox.showwarning("Autostage", f"Could not save debug report: {e}")

    def open_folder(self):
        folder = self.last_folder or paths.output_root()
        os.startfile(str(folder))  # noqa: S606 - opens Explorer

    # -- taskbar / install -------------------------------------------------------
    def init_taskbar(self):
        from .taskbar import TaskbarButton
        try:
            self.taskbar = TaskbarButton(self.root)
        except Exception:
            self.taskbar = None

    def job_finished(self, problem: bool):
        """Clear the taskbar progress (red if something needs a look) and flash the button."""
        if self.taskbar:
            self.taskbar.clear(problem=problem)
            self.taskbar.flash()
        # Always bring the window to the front when a run finishes, so the user can
        # see the result even if Autostage ended up behind Premiere.
        self.root.lift()
        self.root.focus_force()

    def _settings(self) -> dict:
        import json
        try:
            return json.loads((paths.appdata() / paths.APP_NAME / "settings.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}

    def _save_setting(self, key, value):
        import json
        st = self._settings()
        st[key] = value
        f = paths.appdata() / paths.APP_NAME / "settings.json"
        try:
            f.parent.mkdir(parents=True, exist_ok=True)
            f.write_text(json.dumps(st, indent=1), encoding="utf-8")
        except OSError:
            pass

    def offer_install(self):
        from . import install
        if install.is_installed_copy() or self._settings().get("install_prompt") == "never":
            return
        if self.worker and self.worker.is_alive():
            self.root.after(3000, self.offer_install)
            return
        ans = messagebox.askyesnocancel(
            "Premiere Autostage",
            "Install the tool on this PC?\n\n"
            "It copies itself to a permanent folder and adds a Start menu and desktop shortcut, "
            "so you can pin it to the taskbar and stop running it from Downloads. "
            "Updates then replace it in place, so the pin keeps working.\n\n"
            "Yes = install now     No = not now     Cancel = don't ask again")
        if ans is None:
            self._save_setting("install_prompt", "never")
        elif ans:
            self.install_here(confirm=False)

    def check_panel_update(self):
        from . import panel_install
        try:
            not_installed = panel_install.installed_version() is None
            changed = panel_install.panel_changed()
        except Exception:
            return

        if not_installed:
            # First run on this machine — install silently, no prompt needed.
            def go():
                for line in panel_install.install():
                    self.log(line)
                self.log("Autostage Bridge panel installed. Restart Premiere, then open "
                         "Window > Extensions (Legacy) > Autostage Bridge.")
                messagebox.showinfo(
                    "Panel installed",
                    "Autostage Bridge panel has been installed.\n\n"
                    "Please restart Premiere Pro, then open:\n"
                    "Window > Extensions (Legacy) > Autostage Bridge")
            self.start("Installing panel", go)
            return

        if not changed:
            return
        if not messagebox.askyesno(
                "Panel update",
                "The Autostage Bridge panel has been updated. Reinstall it now?\n\n"
                "After reinstalling, restart Premiere to load the new version."):
            return

        def go():
            for line in panel_install.install():
                self.log(line)
            self.log("Panel updated — restart Premiere to load the new version.")
        self.start("Updating panel", go)

    def install_here(self, confirm: bool = True):
        import sys
        from . import install, updater
        if not getattr(sys, "frozen", False):
            messagebox.showinfo("Autostage", "Only the .exe can be installed.")
            return
        if self.worker and self.worker.is_alive():
            messagebox.showinfo("Autostage", "Wait until the current job has finished.")
            return
        here = install.is_installed_copy()
        if confirm and not messagebox.askyesno(
                "Autostage",
                ("Remake the Start menu and desktop shortcuts?" if here else
                 f"Copy the tool to\n{install.installed_exe()}\nand add Start menu and desktop shortcuts?")):
            return
        try:
            exe = install.install(self.log)
        except Exception as e:
            messagebox.showwarning("Autostage", f"Install failed: {e}")
            return
        pin = ("To pin it: right-click its button on the taskbar while it's open and choose "
               "'Pin to taskbar' (or right-click 'Premiere Autostage' in the Start menu > Pin to taskbar).")
        if here:
            messagebox.showinfo("Autostage", "Shortcuts made.\n\n" + pin)
            return
        messagebox.showinfo("Autostage", "Installed. The installed copy opens now and this one closes.\n\n"
                            + pin + "\n\nYou can delete the copy in your Downloads folder.")
        updater.launch(exe)
        self.root.destroy()

    def on_close(self):
        if self.worker and self.worker.is_alive():
            if not messagebox.askyesno("Autostage", "A job is running. Stop it and close?"):
                return
            self.stop.set()
        self.root.destroy()


def _hms(seconds: float) -> str:
    seconds = int(seconds)
    h, m = seconds // 3600, seconds // 60 % 60
    return f"{h}:{m:02d}:{seconds % 60:02d}" if h else f"{m}:{seconds % 60:02d}"
