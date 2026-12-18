"""Resume after a crash, and the Warp analysis check (Premiere faked)."""
import threading

import pytest

from app import job as jobmod, premiere_proc, resume, warp


def nests(n):
    return [dict(track=1, index=i, name=f"Nested Sequence {i}", start=float(i * 3), end=float(i * 3 + 2),
                 piName="n", isSequence=True, mediaPath="", components=[]) for i in range(n)]


@pytest.fixture
def fake_premiere(monkeypatch):
    monkeypatch.setattr(premiere_proc, "find_premiere", lambda: [premiere_proc.PremiereProcess(1, "x", "23.2")])
    monkeypatch.setattr(premiere_proc, "premiere_windows", lambda pids, min_size=150: [])
    done = []

    def fake_stab(bridge, args, clip, pid, reader, log, trace=False):
        if clip["name"] in fake_stab.crash_on:
            raise RuntimeError("Premiere crashed")
        done.append(clip["name"])
        return warp.WarpResult(True, 1.0, "counter=408")
    fake_stab.crash_on = set()
    monkeypatch.setattr(warp, "stabilise_nest", fake_stab)
    return fake_stab, done


class Bridge:
    def __init__(self, clips, report=None):
        self.clips, self.report, self.saves = clips, report or [], 0

    def call(self, expr, timeout=0):
        if expr.startswith("AS.listClips"):
            return {"fps": 25, "zeroPoint": 0, "clips": self.clips}
        if expr.startswith("AS.saveProject"):
            self.saves += 1
            return {"saved": True}
        if expr.startswith("AS.openSeq"):
            return {"id": "S9", "name": "Stage 9 X"}
        if expr.startswith("AS.activeInfo"):
            return {"id": "S9", "name": "Stage 9 X", "playhead": 0}
        if expr.startswith("AS.warpReport"):
            return self.report
        raise AssertionError(expr)


def make_job(bridge, **kw):
    return jobmod.Job(bridge, lambda *a: None, lambda *a: None, threading.Event(), None, None,
                      kw.pop("do_colour", False), kw.pop("do_warp", True), **kw)


def test_after_filter_uses_start_then_track():
    clips = [dict(start=1.0, track=1), dict(start=1.0, track=2), dict(start=2.0, track=1)]
    assert resume.after_filter(clips, [1.0, 1]) == clips[1:]
    assert resume.after_filter(clips, None) == clips


def test_crash_then_resume_carries_on_from_last_save(fake_premiere):
    stab, done = fake_premiere
    stab.crash_on = {"Nested Sequence 13"}
    b = Bridge(nests(20))
    j = make_job(b, continue_from={"id": "S9", "name": "Stage 9 X", "playhead": 0})
    with pytest.raises(RuntimeError):
        j.run()
    st = resume.load()
    assert resume.resumable(st) and st["phase"] == "warp"
    assert st["after_name"] == "Nested Sequence 9"          # last save was after 10 nests
    assert "Nested Sequence 9" in resume.describe(st)

    stab.crash_on = set()
    done.clear()
    s = make_job(Bridge(nests(20)), resume=st).run()
    assert done == [f"Nested Sequence {i}" for i in range(10, 20)]
    assert s.stabilised == 10
    assert not resume.resumable(resume.load())                # finished


def test_stop_is_resumable_and_colour_phase_resumes_then_warps(fake_premiere, monkeypatch):
    from app import colour
    calls = []

    def fake_colour(bridge, clicker, seq_id, clip, js):
        calls.append(clip["name"])
        if len(calls) == 4:
            stop.set()
        return type("R", (), {"ok": True, "attempts": 1, "detail": "ok"})()
    monkeypatch.setattr(colour, "colour_clip", fake_colour)
    monkeypatch.setattr(colour, "AutoClicker", lambda *a, **k: None)
    stop = threading.Event()
    b = Bridge(nests(6))
    j = jobmod.Job(b, lambda *a: None, lambda *a: None, stop, None, None, True, True,
                   continue_from={"id": "S9", "name": "Stage 9 X", "playhead": 0})
    j.run()
    st = resume.load()
    assert st["phase"] == "colour" and st["after_name"] == "Nested Sequence 3"
    calls.clear()
    _, done = fake_premiere
    s = make_job(Bridge(nests(6)), resume=st).run()
    assert calls == ["Nested Sequence 4", "Nested Sequence 5"]
    assert len(done) == 6 and s.stabilised == 6               # then Warp on every nest


def test_check_warp_finds_unanalysed_and_missing(fake_premiere):
    _, done = fake_premiere
    clips = nests(5)
    report = [dict(track=1, index=0, name="Nested Sequence 0", start=0.0, count=1, counter=408, method=0),
              dict(track=1, index=1, name="Nested Sequence 1", start=3.0, count=1, counter=0, method=0),
              dict(track=1, index=2, name="Nested Sequence 2", start=6.0, count=1, counter="408.0", method=0),
              dict(track=1, index=3, name="Nested Sequence 3", start=9.0, count=1, counter=104, method=0)]
    asked = []
    j = make_job(Bridge(clips, report))
    s = j.check_warp(lambda m: asked.append(m) or True)
    assert "2 nests have Warp but it isn't analysed" in asked[0]
    assert "1 nests have no Warp" in asked[0]
    assert done == ["Nested Sequence 1", "Nested Sequence 3", "Nested Sequence 4"]
    assert s.stabilised == 3 and not resume.resumable(resume.load())

    done.clear()
    j = make_job(Bridge(clips, report))
    j.check_warp(lambda m: False)
    assert done == []
