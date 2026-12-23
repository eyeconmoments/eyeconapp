import sys, pathlib
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

from app.stages import parse, next_name, group_films, plan_next
from app.classify import classify, COLOUR, COLOUR_WARP, SKIP


def test_parse_basic():
    s = parse("Smith Wedding Stage 4")
    assert s.number == 4 and s.film_label == "Smith Wedding"
    assert next_name(s) == "Smith Wedding Stage 5"


def test_case_spacing_padding():
    assert parse("smith wedding STAGE4").number == 4
    assert next_name(parse("Jones Stage 09")) == "Jones Stage 10"
    assert next_name(parse("Jones stage 9 final")) == "Jones stage 10 final"
    assert parse("Backstage 3") is None
    assert parse("Smith Wedding") is None
    assert parse("Stage 12").number == 12


def test_grouping_and_plan():
    seqs = [{"name": n} for n in [
        "Smith Wedding Stage 1", "Smith Wedding Stage 4", "smith wedding  stage 3",
        "Khan Wedding Stage 5", "Khan Wedding Stage 2", "Random seq"]]
    films = group_films(seqs)
    assert [f.label for f in films] == ["Khan Wedding", "Smith Wedding"]
    smith = films[1]
    assert smith.latest_number == 4
    plan = plan_next(smith, [s["name"] for s in seqs])
    assert plan["new_name"] == "Smith Wedding Stage 5" and not plan["problems"]


def test_plan_conflicts():
    seqs = [{"name": "A Stage 2"}, {"name": "A Stage 2"}, {"name": "A Stage 3 "}]
    plan = plan_next(group_films(seqs)[0], [s["name"] for s in seqs])
    assert plan["problems"] == []  # Stage 3 is latest; "A Stage 4" doesn't exist
    seqs.append({"name": "A Stage 3"})
    plan = plan_next(group_films(seqs)[0], [s["name"] for s in seqs])
    assert "2 sequences are all Stage 3" in plan["problems"][0]


def test_classify():
    assert classify({"piName": "x", "isSequence": True, "isMulticam": False})[0] == COLOUR_WARP
    assert classify({"piName": "x", "isSequence": True, "isMulticam": True})[0] == COLOUR
    assert classify({"piName": "a.mp4", "mediaPath": "D:/a.mp4"})[0] == COLOUR
    assert classify({"piName": "t", "isMGT": True})[0] == SKIP
    assert classify({"piName": "Adjustment Layer", "mediaPath": ""}) == (SKIP, "no media file (adjustment layer)")
    assert classify({"piName": None})[0] == SKIP


def test_stage_choices_and_names():
    from app.job import stage_choices, name_problem
    seqs = [{"name": "Stage 2", "id": "a"}, {"name": "Stage 5 RTSO - COL/STAB/FINAL 15.12.2026", "id": "b"},
            {"name": "Stage 3 BOB", "id": "c"}, {"name": "Trailer", "id": "d"}]
    ch = stage_choices(seqs)
    assert [c.seq_id for c in ch] == ["b", "c", "a"]
    assert ch[0].suggested == "Stage 6 RTSO - COL/STAB/FINAL 15.12.2026"
    assert name_problem("stage 3 bob", seqs)
    assert name_problem(" x", seqs)
    assert name_problem(ch[0].suggested, seqs) is None


def test_job_make_stage_and_summary():
    import threading
    from app.job import Job, StageChoice, format_summary
    calls = []

    class FakeBridge:
        def call(self, expr, timeout=0):
            calls.append(expr)
            if expr.startswith("AS.makeStage"):
                return {"steps": ["duplicated"], "newName": 'Stage 6 "x"', "newId": "9", "sourceClips": 4,
                        "newClips": 4, "isActive": True, "binPath": "\\P", "sourceBinPath": "\\P"}
            return {"saved": True}
    logs = []
    job = Job(FakeBridge(), logs.append, lambda *a: None, threading.Event(),
              StageChoice('Stage 5 "x"', 5, "1", 'Stage 6 "x"'), 'Stage 6 "x"', False, False)
    s = job.run()
    assert calls[0] == 'AS.makeStage("1", "Stage 6 \\"x\\"")'
    assert calls[-1] == "AS.saveProject()" and s.saved and not s.errors
    assert any("New sequence:     Stage 6" in l for l in format_summary(s))


def test_colour_loop_with_fakes(monkeypatch):
    """Colour step: order, skips, retries, 'check by hand', saving every 10."""
    import threading
    from app import job as jobmod, colour, premiere_proc, uiinspect
    monkeypatch.setattr(premiere_proc, "find_premiere", lambda: [premiere_proc.PremiereProcess(1, "x", "23.2")])
    monkeypatch.setattr(premiere_proc, "premiere_windows", lambda pids, min_size=150: [])
    monkeypatch.setattr(colour, "WAITS", (0.3, 0.3, 0.3))
    monkeypatch.setattr(colour.time, "sleep", lambda s: None)
    clicks = []
    monkeypatch.setattr(colour.AutoClicker, "wait_panel_settled", lambda self, timeout=3: None)
    monkeypatch.setattr(colour.AutoClicker, "find", lambda self, force=False: None)
    monkeypatch.setattr(colour.AutoClicker, "click", lambda self: clicks.append(1))
    clips = [dict(track=1, index=i, name=f"c{i}.mov", start=float(i), end=i + 1.0, piName="x",
                  mediaPath="D:/x", components=[]) for i in range(12)]
    clips.append(dict(track=2, index=0, name="Adjustment Layer", start=0.5, end=3, piName="Adjustment Layer",
                      mediaPath="", components=[]))
    state = {"clicked": 0}

    class FakeBridge:
        def call(self, expr, timeout=0):
            if expr.startswith("AS.listClips"):
                return {"fps": 25, "zeroPoint": 0, "clips": clips}
            if expr.startswith("AS.prepareColour"):
                state["clicks_at_prep"] = len(clicks)
                return {"reset": {"values": {"Exposure": 0.0}, "analytics": None}, "added": False}
            if expr.startswith("AS.readClipLumetri"):
                bad = '"c5.mov"' in expr  # this clip never changes
                return {"values": {"Exposure": 0.0 if bad or len(clicks) == state["clicks_at_prep"] else 0.7}}
            if expr.startswith("AS.saveProject"):
                state["saves"] = state.get("saves", 0) + 1
                return {"saved": True}
            if expr.startswith("AS.targetAllVideo"):
                return {"targeted": ["V1", "V2"]}
            raise AssertionError(expr)
    logs = []
    j = jobmod.Job(FakeBridge(), logs.append, lambda *a: None, threading.Event(),
                   jobmod.StageChoice("S 1", 1, "1", "S 2"), "S 2", True, False)
    j.new_seq_id = "9"
    j.colour(j.list_clips())
    assert j.summary.coloured == 11
    assert [f[0] for f in j.summary.colour_failed] == ["c5.mov"]
    assert len(clicks) == 11 + 3
    assert state["saves"] == 1  # after 10 clips; the end-of-run save is in run()
    assert any("skip" in l and "Adjustment Layer" in l for l in logs)


def test_colour_indices_passed_through_with_gaps(monkeypatch):
    """Clip indices from surveySequence must reach prepareColour unchanged.
    When QE has Empty gaps, the scripting API clips have non-contiguous indices
    (e.g. 0, 2, 5). The Python layer must not renumber them — the JSX needs the
    original index to do its own index-based QE lookup."""
    import threading
    from app import job as jobmod, colour, premiere_proc, uiinspect
    monkeypatch.setattr(premiere_proc, "find_premiere", lambda: [premiere_proc.PremiereProcess(1, "x", "23.2")])
    monkeypatch.setattr(premiere_proc, "premiere_windows", lambda pids, min_size=150: [])
    monkeypatch.setattr(colour.time, "sleep", lambda s: None)
    monkeypatch.setattr(colour, "WAITS", (0.1, 0.1, 0.1))
    monkeypatch.setattr(colour.AutoClicker, "wait_panel_settled", lambda self, timeout=3: None)
    monkeypatch.setattr(colour.AutoClicker, "find", lambda self, force=False: None)
    monkeypatch.setattr(colour.AutoClicker, "click", lambda self: None)
    # Non-contiguous indices (0, 2, 5) — as if gaps sat at positions 1, 3, 4 in the QE track
    clips = [
        dict(track=1, index=0, name="a.mov", start=0.0, end=2.0, piName="a.mov", mediaPath="D:/a.mov", components=[]),
        dict(track=1, index=2, name="b.mov", start=5.0, end=7.0, piName="b.mov", mediaPath="D:/b.mov", components=[]),
        dict(track=1, index=5, name="c.mov", start=12.0, end=14.0, piName="c.mov", mediaPath="D:/c.mov", components=[]),
    ]
    prepare_calls = []

    class FakeBridge:
        def call(self, expr, timeout=0):
            if expr.startswith("AS.listClips"):
                return {"fps": 25, "zeroPoint": 0, "clips": clips}
            if expr.startswith("AS.prepareColour"):
                prepare_calls.append(expr)
                return {"reset": {"values": {"Exposure": 0.0}, "analytics": None}, "added": False}
            if expr.startswith("AS.readClipLumetri"):
                return {"values": {"Exposure": 0.7}}
            if expr.startswith("AS.saveProject"):
                return {"saved": True}
            if expr.startswith("AS.targetAllVideo"):
                return {"targeted": ["V1"]}
            raise AssertionError(expr)

    j = jobmod.Job(FakeBridge(), lambda *a: None, lambda *a: None, threading.Event(),
                   jobmod.StageChoice("S 1", 1, "1", "S 2"), "S 2", True, False)
    j.new_seq_id = "9"
    j.colour(j.list_clips())
    # The 3 clips were coloured, indices 0, 2, 5 passed through to prepareColour
    assert j.summary.coloured == 3
    for idx, name in [(0, "a.mov"), (2, "b.mov"), (5, "c.mov")]:
        assert any(f", {idx}," in call and f'"{name}"' in call for call in prepare_calls), \
            f"index {idx} / {name} not in {prepare_calls}"


def test_continue_from_playhead():
    import threading
    from app.job import Job

    clips = [dict(track=1, index=i, name=f"c{i}", start=float(i * 2), end=float(i * 2 + 2), piName="x",
                  mediaPath="D:/x", components=[]) for i in range(5)]

    class FB:
        def call(self, expr, timeout=0):
            assert expr.startswith("AS.listClips(\"S5\")"), expr
            return {"fps": 25, "zeroPoint": 0, "clips": clips}
    logs = []
    j = Job(FB(), logs.append, lambda *a: None, threading.Event(), None, None, True, False,
            continue_from={"id": "S5", "name": "Stage 5", "playhead": 5.0})
    j.new_seq_id = "S5"
    got = j.list_clips()
    assert [c["name"] for c in got] == ["c2", "c3", "c4"]   # c2 (4-6 s) is under the playhead
    assert "3 of 5 clips" in logs[-1]


def test_render_runs_after_job_and_is_skipped_on_stop(monkeypatch):
    import threading
    from app import job as jobmod, render
    calls = []

    def fake_render(bridge, seq_id, js, log, stop):
        calls.append(seq_id)
        return 90.0
    monkeypatch.setattr(render, "render_in_to_out", fake_render)

    class B:
        def call(self, expr, timeout=0):
            return {"saved": True}
    src = jobmod.StageChoice(name="Stage 9 X", number=9, seq_id="s9", suggested="Stage 10 X")
    for stopped in (False, True):
        stop = threading.Event()
        if stopped:
            stop.set()
        j = jobmod.Job(B(), lambda *a: None, lambda *a: None, stop, src, "", False, False,
                       continue_from={"id": "s9", "name": "Stage 9 X", "playhead": 0}, do_render=True)
        s = j.run()
        text = "\n".join(jobmod.format_summary(s))
        if stopped:
            assert "skipped" in s.rendered and "Render In to Out: skipped" in text
        else:
            assert s.rendered.startswith("done") and calls == ["s9"]


def test_update_relaunch_does_not_inherit_pyinstaller_state():
    from app.updater import clean_env
    env = clean_env({"PATH": "x", "_MEIPASS2": "C:/t/_MEI1", "_PYI_ARCHIVE_FILE": "a",
                     "_PYI_PARENT_PROCESS_LEVEL": "1", "_PYI_APPLICATION_HOME_DIR": "C:/t/_MEI1"})
    assert env == {"PATH": "x", "PYINSTALLER_RESET_ENVIRONMENT": "1"}


def test_why_no_answer_tells_crash_from_closed_panel_from_busy(monkeypatch):
    from app import premiere_proc as pp

    class B:
        def __init__(self, panel):
            self.panel = panel

        def hello(self):
            if not self.panel:
                raise OSError("refused")
            return {}
    monkeypatch.setattr(pp, "find_premiere", lambda: [])
    assert "closed (crashed?)" in pp.why_no_answer(B(True))
    monkeypatch.setattr(pp, "find_premiere", lambda: [pp.PremiereProcess(1, "x", "23.2")])
    monkeypatch.setattr(pp, "is_hung", lambda pid: True)
    assert "Not Responding" in pp.why_no_answer(B(True))
    monkeypatch.setattr(pp, "is_hung", lambda pid: False)
    assert "panel isn't running" in pp.why_no_answer(B(False))
    assert pp.why_no_answer(B(True)).startswith("Premiere is busy")


def test_jpegs_are_skipped_other_stills_coloured():
    from app.classify import COLOUR, SKIP, classify
    for path in ("D:/Wedding/IMG_0012.JPG", "d:/x/photo.jpeg", "D:/x/a.JFIF"):
        assert classify(dict(piName="p", mediaPath=path)) == (SKIP, "JPEG photo")
    assert classify(dict(piName="p", mediaPath="D:/x/logo.png"))[0] == COLOUR
    assert classify(dict(piName="p", mediaPath="D:/x/clip.mp4"))[0] == COLOUR
