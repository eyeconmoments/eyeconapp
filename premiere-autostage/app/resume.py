"""Where the last run got to, as of its last project save.

Written every time the tool saves the project, so after a crash (of Premiere or
of this tool) the next run can pick up from the last saved clip. Anything done
after that save may be lost in the crash, so it is redone: at most 9 clips.
"""
from __future__ import annotations

import json
from datetime import datetime

from . import paths

PHASES = ("colour", "warp", "render", "done")
PHASE_TEXT = {"colour": "colouring", "warp": "Warp Stabilizer", "render": "the render", "done": "finished"}


def state_file():
    return paths.appdata() / paths.APP_NAME / "last_run.json"


def load() -> dict | None:
    try:
        st = json.loads(state_file().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(st, dict) or st.get("phase") not in PHASES or not st.get("seq_id"):
        return None
    return st


def write(st: dict):
    st = dict(st, updated=datetime.now().strftime("%Y-%m-%d %H:%M"))
    f = state_file()
    try:
        f.parent.mkdir(parents=True, exist_ok=True)
        tmp = f.with_suffix(".tmp")
        tmp.write_text(json.dumps(st, indent=1), encoding="utf-8")
        tmp.replace(f)
    except OSError:
        pass   # never let bookkeeping break a run


def resumable(st: dict | None) -> bool:
    return bool(st) and st.get("phase") != "done"


def describe(st: dict) -> str:
    where = f"after {st['after_tc']} ({st.get('after_name', '')})" if st.get("after") else "from the start"
    return (f"'{st.get('seq_name')}': {PHASE_TEXT[st['phase']]}, {where}"
            f"  [last saved {st.get('updated', '?')}]")


def after_filter(clips: list, after) -> list:
    """Clips that come after (start, track) in timeline order."""
    if not after:
        return list(clips)
    a_start, a_track = float(after[0]), int(after[1])
    return [c for c in clips
            if c["start"] > a_start + 1e-6 or (abs(c["start"] - a_start) <= 1e-6 and c["track"] > a_track)]
