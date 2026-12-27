"""Entry point. Run with no arguments for the window, or --selftest FILE."""
from __future__ import annotations

import json
import sys


def selftest(out_path: str) -> int:
    """Used by the build to prove the packaged .exe works on Windows."""
    results = {}
    ok = True
    try:
        from . import screen
        results["dpi"] = screen.enable_dpi_awareness()
        from . import bridge, classify, diagnostics, job, lumetri_ui, updater, warp, ocr, panel_install, premiere_proc, render, stages, uiinspect  # noqa
        import pywinauto  # noqa: F401
        results["imports"] = "ok"
        results["build"] = updater.current_build()
        results["jsx_bytes"] = len(__import__("app.paths", fromlist=["x"]).jsx_library())
        results["panel_version"] = panel_install.bundled_version()
        assert stages.next_name(stages.parse("Smith Wedding Stage 4")) == "Smith Wedding Stage 5"
        results["monitors"] = [m.__dict__ for m in screen.monitors()]
        results["premiere"] = [p.__dict__ for p in premiere_proc.find_premiere()]
    except Exception as e:
        ok = False
        results["error"] = f"{type(e).__name__}: {e}"
    try:  # the window can be built and drawn
        import tkinter as tk
        from .gui import App
        root = tk.Tk()
        app = App(root, "selftest", auto_refresh=False)
        root.update()
        from . import taskbar
        app.init_taskbar()
        results["taskbar"] = "ok" if app.taskbar and app.taskbar.ok else getattr(app.taskbar, "error", "none")
        if app.taskbar:
            app.taskbar.progress(3, 10)
            app.taskbar.clear()
        results["icon_bundled"] = taskbar.icon_file().exists()
        root.destroy()
        results["gui"] = "ok"
    except Exception as e:
        ok = False
        results["gui"] = f"{type(e).__name__}: {e}"
    try:  # OCR may be missing on build servers; report, don't fail
        from PIL import Image, ImageDraw, ImageFont
        from . import ocr
        img = Image.new("RGB", (420, 80), (35, 35, 35))
        try:
            font = ImageFont.truetype("arial.ttf", 28)
        except OSError:
            font = ImageFont.load_default()
        ImageDraw.Draw(img).text((10, 20), "Auto  Reset  Exposure", fill=(220, 220, 220), font=font)
        results["ocr"] = [w.text for w in ocr.read_words(img)]
    except Exception as e:
        import traceback
        results["ocr"] = f"unavailable: {type(e).__name__}: {e}"
        results["ocr_trace"] = traceback.format_exc()
    try:  # the packaged exe can reach the update link over HTTPS
        from . import updater
        info = updater.check()
        results["update_check"] = "ok (newer build available)" if info else "ok (up to date)"
    except Exception as e:
        ok = False
        results["update_check"] = f"{type(e).__name__}: {e}"
    try:  # each download route on its own
        import os
        import ssl
        import subprocess
        import urllib.request
        import certifi
        from . import updater
        results["certifi_bundled"] = os.path.exists(certifi.where())
        ctx = ssl.create_default_context(cafile=certifi.where())
        urllib.request.urlopen(updater.BASE + "version.json", timeout=20, context=ctx).read()
        results["route_bundled_certs"] = "ok"
        curl = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "curl.exe")
        out = subprocess.run([curl, "-sSfL", updater.BASE + "version.json"], capture_output=True, timeout=30)
        results["route_curl"] = "ok" if out.returncode == 0 and b"build" in out.stdout else out.stderr.decode()[:200]
        if results["route_curl"] != "ok" or not results["certifi_bundled"]:
            ok = False
    except Exception as e:
        ok = False
        results["download_routes"] = f"{type(e).__name__}: {e}"
    try:  # shortcuts (with the taskbar identity) can be made
        import tempfile
        from pathlib import Path
        from . import install
        d = Path(tempfile.mkdtemp())
        lnk = d / "test.lnk"
        install.make_shortcut(lnk, Path(sys.executable))
        results["shortcut"] = "ok" if lnk.exists() else "not created"
        results["shortcut_places"] = [str(p) for p in install.shortcut_places()]
    except Exception as e:
        results["shortcut"] = f"{type(e).__name__}: {e}"
    results["ok"] = ok
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(results, f, indent=2, default=str)
    return 0 if ok else 1


def main() -> int:
    if len(sys.argv) >= 3 and sys.argv[1] == "--selftest":
        return selftest(sys.argv[2])
    if len(sys.argv) >= 3 and sys.argv[1] in ("--relaunch-test", "--relaunch-test-raw"):
        # Build check: start a copy of this exe the way an update does, then quit at once
        # (deleting this exe's temp folder). The copy must still start and pass its selftest.
        # Exactly like updater.install: rename this exe out of the way, put the "new" one at the
        # same path, start it.
        import os
        import shutil
        from . import updater
        exe = updater.running_exe()
        old = exe.with_name(exe.stem + ".old.exe")
        if old.exists():
            old.unlink()
        os.replace(exe, old)
        shutil.copy2(old, exe)
        updater.launch(exe, ["--selftest", sys.argv[2]], clean=sys.argv[1] == "--relaunch-test")
        return 0
    from . import screen, taskbar
    dpi = screen.enable_dpi_awareness()  # must happen before any window exists
    taskbar.set_app_id()
    import tkinter as tk
    from .gui import App
    root = tk.Tk()
    try:
        import sv_ttk
        sv_ttk.set_theme("dark")
    except Exception:
        pass
    App(root, dpi)
    root.mainloop()
    return 0


if __name__ == "__main__":
    sys.exit(main())
