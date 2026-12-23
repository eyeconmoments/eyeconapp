"""Save a debug report ZIP: log, screenshots, monitor layout and Premiere version."""
from __future__ import annotations

import datetime
import io
import json
import zipfile
from pathlib import Path

from . import paths, screen


def save_bundle(log_lines: list[str], run_folder: Path | None,
                premiere_version: str | None = None) -> Path:
    """Create a debug ZIP in the output folder and return its path."""
    ts = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    dest = paths.output_root() / f"autostage-debug-{ts}.zip"

    with zipfile.ZipFile(dest, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        # 1. Log from this session
        zf.writestr("log.txt", "\n".join(log_lines))

        # 2. Monitor / scaling layout
        layout = {
            "app_version": paths.APP_VERSION,
            "premiere_version": premiere_version or "unknown",
            "monitors": screen.monitor_layout_summary(),
            "timestamp": ts,
        }
        zf.writestr("monitor_layout.json", json.dumps(layout, indent=2))

        # 3. Screenshots from the most recent run folder (if any)
        if run_folder and run_folder.is_dir():
            for img_path in run_folder.glob("*.png"):
                zf.write(img_path, f"screenshots/{img_path.name}")
            # Include any saved log from that run
            log_file = run_folder / "log.txt"
            if log_file.exists():
                zf.write(log_file, "run_log.txt")

        # 4. Settings (strip the calibration blobs to keep the zip small)
        try:
            from . import settings
            s = settings.load()
            s_clean = {k: v for k, v in s.items() if k != "calibration"}
            s_clean["calibration_entries"] = len(s.get("calibration") or {})
            zf.writestr("settings.json", json.dumps(s_clean, indent=2))
        except Exception as e:
            zf.writestr("settings.json", f"error reading settings: {e}")

    return dest
