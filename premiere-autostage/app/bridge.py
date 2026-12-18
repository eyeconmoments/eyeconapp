"""Talks to the Autostage Bridge panel running inside Premiere."""
from __future__ import annotations

import json
import urllib.error
import urllib.request

from . import paths

# Never send loopback traffic through a corporate/system proxy.
_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


class BridgeError(Exception):
    """The panel isn't reachable (not installed, not open, Premiere closed)."""


class JsxError(Exception):
    """The ExtendScript itself failed inside Premiere."""


class Bridge:
    def __init__(self):
        self._lib = paths.jsx_library()
        self.info: dict | None = None

    def _load_info(self) -> dict:
        f = paths.bridge_info_file()
        if not f.exists():
            raise BridgeError(
                "The Autostage Bridge panel has never started. In Premiere open "
                "Window > Extensions (Legacy on newer Premiere) > Autostage Bridge (install it first if it isn't listed).")
        try:
            self.info = json.loads(f.read_text(encoding="utf-8"))
        except (OSError, ValueError) as e:
            raise BridgeError(f"Could not read {f}: {e}")
        return self.info

    def _request(self, method: str, route: str, body: bytes | None, timeout: float) -> str:
        info = self._load_info()  # re-read each time: Premiere may have restarted
        req = urllib.request.Request(
            f"http://127.0.0.1:{info['port']}{route}", data=body, method=method,
            headers={"X-Autostage-Token": info["token"], "Content-Type": "text/plain; charset=utf-8"})
        try:
            with _OPENER.open(req, timeout=timeout) as resp:
                return resp.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError as e:
            raise BridgeError(f"Bridge refused the request ({e.code}). Close and reopen the "
                              "Autostage Bridge panel in Premiere.")
        except (urllib.error.URLError, ConnectionError, TimeoutError, OSError) as e:
            raise BridgeError(
                "Can't reach the Autostage Bridge panel. Is Premiere open with "
                f"Window > Extensions (Legacy on newer Premiere) > Autostage Bridge showing 'Ready'? ({e})")

    def hello(self) -> dict:
        return json.loads(self._request("GET", "/hello", None, 5))

    def call(self, expression: str, timeout: float = 120):
        """Runs `expression` (a JS expression using the AS library) and returns its result."""
        script = self._lib + "\nAS.run(function () { return " + expression + "; });"
        raw = self._request("POST", "/eval", script.encode("utf-8"), timeout)
        if raw.strip() in ("", "EvalScript error."):
            raise JsxError(f"ExtendScript failed to run ({raw.strip() or 'empty reply'}).")
        try:
            data = json.loads(raw)
        except ValueError:
            raise JsxError(f"Unexpected reply from Premiere: {raw[:200]}")
        if not data.get("ok"):
            raise JsxError(data.get("error") or "unknown ExtendScript error")
        return data.get("result")
