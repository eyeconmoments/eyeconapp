"""Finding the latest "Stage N" sequence per film and naming the next one.

A sequence belongs to a film by its name with the stage number blanked out, so
"Smith Wedding Stage 4" and "smith wedding  stage 5" are the same film.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field

# "Stage" followed by a number, case-insensitive. Not preceded by a letter
# (so "Backstage 2" doesn't match); the number must not continue (Stage 12 is 12).
STAGE_RE = re.compile(r"(?<![A-Za-z])stage\s*(\d+)(?!\d)", re.IGNORECASE)


@dataclass(frozen=True)
class StageName:
    name: str           # full sequence name as in Premiere
    number: int         # N
    film_key: str       # normalised name without the number, for grouping
    film_label: str     # human-readable film name, e.g. "Smith Wedding"
    digits_span: tuple  # (start, end) of the digits in `name`


def parse(name: str) -> StageName | None:
    matches = list(STAGE_RE.finditer(name))
    if not matches:
        return None
    m = matches[-1]  # if "Stage" appears twice, the last one is the stage number
    start, end = m.span(1)
    rest = name[:m.start()] + "stage #" + name[m.end():]
    key = re.sub(r"\s+", " ", rest).strip().lower()
    label = name[:m.start()].strip(" -_") or name[m.end():].strip(" -_") or name
    return StageName(name, int(m.group(1)), key, label, (start, end))


def next_name(stage: StageName) -> str:
    """Same name with N+1, keeping zero padding ("Stage 04" -> "Stage 05")."""
    start, end = stage.digits_span
    digits = stage.name[start:end]
    new = str(stage.number + 1).zfill(len(digits))
    return stage.name[:start] + new + stage.name[end:]


@dataclass
class Film:
    key: str
    label: str
    sequences: list = field(default_factory=list)  # list of (StageName, seq dict)

    @property
    def latest(self):
        top = max(s.number for s, _ in self.sequences)
        return [(s, d) for s, d in self.sequences if s.number == top]

    @property
    def latest_number(self) -> int:
        return max(s.number for s, _ in self.sequences)


def group_films(sequences: list[dict]) -> list[Film]:
    """sequences: dicts with at least 'name'. Returns films sorted by label."""
    films: dict[str, Film] = {}
    for seq in sequences:
        st = parse(seq.get("name") or "")
        if not st:
            continue
        film = films.setdefault(st.film_key, Film(st.film_key, st.film_label))
        film.sequences.append((st, seq))
    return sorted(films.values(), key=lambda f: f.label.lower())


def plan_next(film: Film, all_names: list[str]) -> dict:
    """What Stage 1 would do for this film. Problems are reported, not guessed."""
    latest = film.latest
    stage, seq = latest[0]
    new = next_name(stage)
    problems = []
    if len(latest) > 1:
        problems.append(f"{len(latest)} sequences are all Stage {stage.number}: "
                        + ", ".join(repr(s.name) for s, _ in latest))
    if any(n.strip().lower() == new.strip().lower() for n in all_names):
        problems.append(f"a sequence named {new!r} already exists")
    return {"film": film.label, "source": stage.name, "source_seq": seq,
            "new_name": new, "problems": problems}
