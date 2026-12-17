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
              StageChoice('Stage 5 "x"', 5, "1", 'Stage 6 "x"'), 'Stage 6 "x"', True, True)
    s = job.run()
    assert calls[0] == 'AS.makeStage("1", "Stage 6 \\"x\\"")'
    assert calls[-1] == "AS.saveProject()" and s.saved and not s.errors
    assert any("New sequence:     Stage 6" in l for l in format_summary(s))
