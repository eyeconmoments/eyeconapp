"""Push live Autostage run status to the Eyecon web app.

Only active if the user has set status_push_url and status_push_token in
settings.json.  The token is never in the app binary or public download.
"""
from __future__ import annotations

import json
import re
import threading
import time
import urllib.request

_MIN_INTERVAL = 10  # seconds between pushes


def _stage_label(name: str) -> str:
    """Return just the 'Stage N' part of the sequence name, dropping any client
    suffix (e.g. 'Stage 6 SAM MUSIC' → 'Stage 6').  The GET endpoint has no
    server-side user auth, so the stored name must not carry client names."""
    m = re.match(r'(Stage\s+\d+)', name or '', re.IGNORECASE)
    return m.group(1) if m else "Autostage run"


class StatusPusher:
    def __init__(self, url: str, token: str, seq_name: str):
        self._url = url
        self._token = token
        self._lock = threading.Lock()
        self._state: dict = {
            "seq_name": _stage_label(seq_name),
            "phase": "",
            "done": 0,
            "total": 0,
            "colour_failed": [],
            "warp_failed": [],
            "stopped": False,
            "finished": False,
        }
        self._last_push = 0.0

    def on_progress(self, step: str, done: int, total: int):
        with self._lock:
            self._state["phase"] = step
            self._state["done"] = done
            self._state["total"] = total
        self._throttled_push()

    def finish(self, summary):
        with self._lock:
            self._state["stopped"] = bool(summary.stopped)
            self._state["finished"] = not summary.stopped
            self._state["colour_failed"] = [
                {"name": n, "tc": t, "reason": r} for n, t, r in summary.colour_failed
            ]
            self._state["warp_failed"] = [
                {"name": n, "tc": t, "reason": r} for n, t, r in summary.warp_failed
            ]
        self._push()

    def _throttled_push(self):
        now = time.monotonic()
        with self._lock:
            if now - self._last_push < _MIN_INTERVAL:
                return
            self._last_push = now
        threading.Thread(target=self._push, daemon=True).start()

    def _push(self):
        try:
            with self._lock:
                payload = dict(self._state)
                payload["colour_failed"] = list(payload["colour_failed"])
                payload["warp_failed"] = list(payload["warp_failed"])
            data = json.dumps(payload).encode()
            req = urllib.request.Request(
                self._url,
                data=data,
                headers={
                    "Content-Type": "application/json",
                    "Authorization": f"Bearer {self._token}",
                },
            )
            with urllib.request.urlopen(req, timeout=10):
                pass
        except Exception:
            pass


class _NullPusher:
    def on_progress(self, step, done, total):
        pass

    def finish(self, summary):
        pass


def make_pusher(seq_name: str):
    """Return a StatusPusher if the user has configured a URL+token, else a no-op."""
    from . import settings
    url = (settings.get("status_push_url") or "").strip()
    token = (settings.get("status_push_token") or "").strip()
    if url and token:
        return StatusPusher(url, token, seq_name or "")
    return _NullPusher()
