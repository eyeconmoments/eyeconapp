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

    def fake_stab(bridge, args, clip, pid, reader, log, trace=False, progress_fn=None):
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
        self.uncoloured = set()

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
        if expr.startswith("AS.targetAllVideo"):
            self.targeted = True
            return {"targeted": ["V1", "V2", "V3"], "unlocked": ["V3"]}
        if expr.startswith("AS.relock"):
            self.relocked = expr
            return True
        if expr.startswith("AS.colourReport"):
            self.reports = getattr(self, "reports", 0) + 1
            return [dict(track=c["track"], index=c["index"], name=c["name"], start=c["start"],
                         hasLumetri=c["name"] not in self.uncoloured, coloured=c["name"] not in self.uncoloured)
                    for c in self.clips]
        if expr.startswith("AS.setClipLabel"):
            return {"ok": True}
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

    def fake_colour(bridge, clicker, seq_id, clip, js, fail_tracker=None):
        calls.append(clip["name"])
        if len(calls) == 4:
            stop.set()
        return type("R", (), {"ok": True, "attempts": 1, "detail": "ok", "elapsed": 0.0})()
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


def fake_colour(monkeypatch, bridge, fail=(), lost_once=()):
    """lost_once: clips whose first Auto 'works' but isn't there when read back (like V3 untargeted)."""
    from app import colour
    calls = []

    def go(b, clicker, seq_id, clip, js, fail_tracker=None):
        calls.append(clip["name"])
        ok = clip["name"] not in fail
        if ok:
            bridge.uncoloured.discard(clip["name"])
        if clip["name"] in lost_once and calls.count(clip["name"]) == 1:
            bridge.uncoloured.add(clip["name"])
        return type("R", (), {"ok": ok, "attempts": 1, "detail": "ok" if ok else "no change", "elapsed": 0.0})()
    monkeypatch.setattr(colour, "colour_clip", go)
    monkeypatch.setattr(colour, "AutoClicker", lambda *a, **k: None)
    return calls


def media(n, track=1):
    return [dict(track=track, index=i, name=f"V{track} clip {i}", start=float(i * 2), end=float(i * 2 + 2),
                 piName="x", mediaPath="D:/x.mov", components=[]) for i in range(n)]


def test_run_ends_colour_with_a_sweep_that_redoes_missed_clips(fake_premiere, monkeypatch):
    b = Bridge(media(4, 1) + media(3, 3))
    calls = fake_colour(monkeypatch, b, lost_once={"V3 clip 1"})
    j = make_job(b, do_colour=True, do_warp=False,
                 continue_from={"id": "S9", "name": "Stage 9 X", "playhead": 0})
    s = j.run()
    assert b.targeted and "V3" in b.relocked
    assert calls.count("V3 clip 1") == 2              # done again by the sweep
    assert s.sweep.startswith("1 of 7 clips weren't coloured; fixed 1")
    assert not s.colour_failed
    assert "Final sweep:      1 of 7" in "\n".join(jobmod.format_summary(s))


def test_final_sweep_button_fixes_colour_and_warp(fake_premiere, monkeypatch):
    _, warped = fake_premiere
    clips = media(3, 1) + [dict(track=2, index=0, name="Nested Sequence 0", start=1.0, end=3.0,
                                piName="n", isSequence=True, mediaPath="", components=[])]
    b = Bridge(clips, report=[dict(track=2, index=0, name="Nested Sequence 0", start=1.0, count=1, counter=104,
                                   method=0)])
    b.uncoloured = {"V1 clip 2"}
    calls = fake_colour(monkeypatch, b)
    asked = []
    s = make_job(b).final_sweep(lambda m: asked.append(m) or True)
    assert "1 clips aren't coloured" in asked[0] and "1 nests have Warp but it isn't analysed" in asked[0]
    assert calls == ["V1 clip 2"] and warped == ["Nested Sequence 0"]
    assert s.sweep.startswith("re-coloured 1 of 1") and not resume.resumable(resume.load())


def test_final_sweep_keeps_failures_for_hand_check(fake_premiere, monkeypatch):
    b = Bridge(media(2, 3))
    b.uncoloured = {"V3 clip 0"}
    fake_colour(monkeypatch, b, fail={"V3 clip 0"})
    s = make_job(b).final_sweep(lambda m: True)
    assert [f[0] for f in s.colour_failed] == ["V3 clip 0"]


def test_check_colour_lists_only_clips_without_lumetri(fake_premiere, monkeypatch):
    clips = media(3, 1) + media(2, 3) + [dict(track=2, index=0, name="Title 01", start=0.0, end=2.0,
                                              piName="Title 01", mediaPath="", components=[])]
    clips[1]["components"] = ["AE.ADBE Lumetri"]            # has Lumetri (maybe not on Auto): not listed
    for c in clips:
        c.setdefault("hasLumetri", c["name"] == clips[1]["name"])
    b = Bridge(clips)
    b.uncoloured = {"V1 clip 0", "V1 clip 2", "V3 clip 0", "V3 clip 1"}
    calls = fake_colour(monkeypatch, b)
    asked = []
    s = make_job(b).check_colour(lambda m: asked.append(m) or True)
    assert "4 clips have no Lumetri Color (on V1, V3)" in asked[0]
    assert calls == ["V1 clip 0", "V3 clip 0", "V3 clip 1", "V1 clip 2"]   # timeline order, no title
    assert s.sweep.startswith("re-coloured 4 of 4")
