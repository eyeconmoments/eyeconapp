import sys, pathlib
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

from app import warp, premiere_proc


class Clock:
    def __init__(self):
        self.t = 1000.0

    def time(self):
        return self.t

    def sleep(self, s):
        self.t += max(s, 0.01)


def run(monkeypatch, busy_until, clip_len=10.0, errors_at=None, counter_stops=None):
    clock = Clock()
    monkeypatch.setattr(warp, "time", clock)
    start = {}

    def cpu(pid, interval=0.5):
        clock.t += interval
        if "t" not in start:
            return 3.0                       # baseline before Warp is added
        return 80.0 if clock.t - start["t"] < busy_until else 4.0
    monkeypatch.setattr(premiere_proc, "cpu_percent", cpu)

    class Reader:
        def read(self):
            el = clock.t - start["t"]
            if errors_at is not None and el >= errors_at:
                return [], ["Warp Stabilizer requires clip dimensions to match sequence"]
            return (["Analyzing in background (step 1 of 2)"] if el < busy_until else []), []

    stop_at = busy_until if counter_stops is None else counter_stops

    class Bridge:
        def call(self, expr, timeout=0):
            if expr.startswith("AS.removeWarp"):
                return {"before": 0, "after": 0}
            if expr.startswith("AS.applyWarp"):
                start["t"] = clock.t
                return {"Method": 0, "count": 1}
            if expr.startswith("AS.warpState"):
                el = clock.t - start["t"]
                return {"present": True, "AnalysisStatusCounter": int(min(el, stop_at) * 10), "Result": 0}
            raise AssertionError(expr)
    logs = []
    res = warp.stabilise_nest(Bridge(), "x", {"start": 0.0, "end": clip_len}, 1, Reader(), logs.append, trace=True)
    return res, logs


def test_waits_until_all_three_signals_quiet(monkeypatch):
    res, logs = run(monkeypatch, busy_until=40)
    assert res.ok
    assert 40 <= res.seconds <= 60          # not before analysis ends, and not long after
    assert any("counter=" in l for l in logs)


def test_counter_still_moving_keeps_waiting(monkeypatch):
    res, _ = run(monkeypatch, busy_until=20, counter_stops=70)
    assert res.ok and res.seconds >= 70


def test_timeout(monkeypatch):
    res, _ = run(monkeypatch, busy_until=10_000, clip_len=20)
    assert not res.ok and "not finished after 5 min" in res.detail


def test_error_banner(monkeypatch):
    res, _ = run(monkeypatch, busy_until=100, errors_at=5)
    assert not res.ok and "dimensions" in res.detail


def test_done_counter_finishes_early(monkeypatch):
    """The real pattern from Premiere 23.2: 104 while analysing, 305 stabilising, 408 done."""
    clock = Clock()
    monkeypatch.setattr(warp, "time", clock)
    start = {}

    def cpu(pid, interval=0.5):
        clock.t += interval
        if "t" not in start:
            return 2.0
        return 30.0 if clock.t - start["t"] < 12 else 1.0
    monkeypatch.setattr(premiere_proc, "cpu_percent", cpu)

    class Reader:
        def read(self):
            return (["Analyzing in background (step 1 of 2)"] if clock.t - start["t"] < 11 else []), []

    class Bridge:
        def call(self, expr, timeout=0):
            if expr.startswith("AS.removeWarp"):
                return {"before": 0, "after": 0}
            if expr.startswith("AS.applyWarp"):
                start["t"] = clock.t
                return {"Method": 0}
            el = clock.t - start["t"]
            return {"present": True, "AnalysisStatusCounter": 104 if el < 11 else (305 if el < 12 else 408)}
    res = warp.stabilise_nest(Bridge(), "x", {"start": 0.0, "end": 4.0}, 1, Reader(), lambda s: None, trace=False)
    assert res.ok and res.detail == "counter=408"
    assert 12 <= res.seconds <= 17
