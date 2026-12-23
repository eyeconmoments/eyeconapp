"""Persistent user settings (JSON in %APPDATA%\\PremiereAutostage\\settings.json)."""
from __future__ import annotations

import json
from . import paths

_DEFAULTS: dict = {
    "skip_keywords": "logo,title,lyrics,text,lower third,lower3rd",
    "skip_label_colour": "",   # Premiere label-colour name, e.g. "Violet"
    "calibration": {},         # monitor_layout_key -> {x, y, ref_b64}
    # Email summary settings (all optional; email is disabled unless notify_email is set)
    "notify_email": "",        # recipient address
    "smtp_host": "smtp.gmail.com",
    "smtp_port": 587,
    "smtp_user": "",           # sender address / SMTP login
    "smtp_password": "",       # app password — stored locally, never in the app download
    # Live status push to the Eyecon web app (optional; disabled unless both are set)
    "status_push_url": "",     # URL of the autostage-status Netlify function
    "status_push_token": "",   # write token — stored locally, never in the app download
}


def _file():
    return paths.appdata() / paths.APP_NAME / "settings.json"


def load() -> dict:
    try:
        d = json.loads(_file().read_text(encoding="utf-8"))
        return {**_DEFAULTS, **d}
    except (OSError, ValueError):
        return dict(_DEFAULTS)


def save(updates: dict):
    current = load()
    current.update(updates)
    f = _file()
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_text(json.dumps(current, indent=1), encoding="utf-8")


def get(key):
    return load().get(key, _DEFAULTS.get(key))


def set_value(key, value):
    save({key: value})
