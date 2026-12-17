"""The Autostage window. Stage 0: panel install and diagnostics only."""
from __future__ import annotations

import os
import queue
import threading
import tkinter as tk
from tkinter import messagebox, scrolledtext, ttk

from . import paths


class App:
    def __init__(self, root: tk.Tk, dpi_mode: str):
        self.root = root
        self.dpi_mode = dpi_mode
        self.q: queue.Queue = queue.Queue()
        self.lines: list[str] = []
        self.worker: threading.Thread | None = None
        self.stop = threading.Event()
        self.last_folder = None

        root.title(f"Premiere Autostage - {paths.APP_VERSION}")
        root.geometry("900x620")
        root.minsize(640, 400)

        bar = ttk.Frame(root, padding=8)
        bar.pack(fill="x")
        self.btn_install = ttk.Button(bar, text="Install Premiere panel", command=self.install_panel)
        self.btn_diag = ttk.Button(bar, text="Run diagnostics", command=self.run_diag)
        self.btn_warp = ttk.Button(bar, text="Watch Warp status (3 min)", command=self.run_warp)
        self.btn_stop = ttk.Button(bar, text="Stop", command=self.request_stop, state="disabled")
        for b in (self.btn_install, self.btn_diag, self.btn_warp, self.btn_stop):
            b.pack(side="left", padx=(0, 6))
        ttk.Button(bar, text="Open report folder", command=self.open_folder).pack(side="right")
        ttk.Button(bar, text="Copy log", command=self.copy_log).pack(side="right", padx=6)

        self.status = tk.StringVar(value="Ready. Open Premiere with your test project, then Run diagnostics.")
        ttk.Label(root, textvariable=self.status, padding=(8, 0)).pack(fill="x")

        self.text = scrolledtext.ScrolledText(root, wrap="none", font=("Consolas", 9))
        self.text.pack(fill="both", expand=True, padx=8, pady=8)
        self.text.configure(state="disabled")
        root.after(100, self.pump)
        root.protocol("WM_DELETE_WINDOW", self.on_close)

    # -- log plumbing (worker threads never touch tk directly) -------------
    def log(self, line: str):
        self.q.put(line)

    def pump(self):
        try:
            while True:
                line = self.q.get_nowait()
                self.lines.append(line)
                self.text.configure(state="normal")
                self.text.insert("end", line + "\n")
                self.text.see("end")
                self.text.configure(state="disabled")
        except queue.Empty:
            pass
        busy = self.worker is not None and self.worker.is_alive()
        for b in (self.btn_install, self.btn_diag, self.btn_warp):
            b.configure(state="disabled" if busy else "normal")
        self.btn_stop.configure(state="normal" if busy else "disabled")
        self.root.after(100, self.pump)

    def start(self, label: str, fn):
        if self.worker and self.worker.is_alive():
            return
        self.stop.clear()
        self.lines.clear()
        self.text.configure(state="normal")
        self.text.delete("1.0", "end")
        self.text.configure(state="disabled")
        self.status.set(label + "...")

        def body():
            try:
                fn()
                self.root.after(0, lambda: self.status.set(label + " finished."))
            except Exception as e:
                self.log(f"ERROR: {type(e).__name__}: {e}")
                self.root.after(0, lambda: self.status.set(label + " failed - see log."))
            finally:
                self.root.after(500, self.save_log)
                self.root.after(600, lambda: (self.root.lift(), self.root.focus_force()))

        self.worker = threading.Thread(target=body, daemon=True)
        self.worker.start()

    def save_log(self):
        if self.last_folder:
            try:
                (self.last_folder / "log.txt").write_text("\n".join(self.lines), encoding="utf-8")
            except OSError:
                pass

    # -- buttons ------------------------------------------------------------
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
        self.start("Diagnostics", go)

    def run_warp(self):
        from .diagnostics import watch_warp

        def go():
            self.last_folder = watch_warp(self.log, self.stop, seconds=180)
        self.start("Warp watch", go)

    def request_stop(self):
        self.stop.set()
        self.status.set("Stopping after the current step...")

    def copy_log(self):
        self.root.clipboard_clear()
        self.root.clipboard_append("\n".join(self.lines))
        self.status.set("Log copied - paste it into the chat.")

    def open_folder(self):
        folder = self.last_folder or paths.output_root()
        os.startfile(str(folder))  # noqa: S606 - opens Explorer

    def on_close(self):
        if self.worker and self.worker.is_alive():
            if not messagebox.askyesno("Autostage", "A job is running. Stop it and close?"):
                return
            self.stop.set()
        self.root.destroy()
