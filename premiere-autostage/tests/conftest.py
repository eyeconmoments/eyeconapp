import pytest


@pytest.fixture(autouse=True)
def _private_appdata(tmp_path, monkeypatch):
    """Keep the resume file (last_run.json) out of the real AppData."""
    monkeypatch.setenv("APPDATA", str(tmp_path / "appdata"))
