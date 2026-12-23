"""Decide what happens to each clip on the new stage's timeline.

Input is one clip dict from AS.surveySequence (jsx). Rules agreed with the user:
  - nested sequence (not multicam): Lumetri Auto + Warp Stabilizer
  - multicam clip:                 Lumetri Auto only
  - clip with a media file (video, PNG/TIFF stills): Lumetri Auto
  - JPEG photos (.jpg/.jpeg): skipped
  - titles, Essential Graphics/MOGRTs, Legacy Titles, adjustment layers,
    colour mattes, black video: skipped. In Premiere these have no media file
    on disk, which is how they are told apart from real footage.
  - clips whose filename contains a skip keyword (user-configurable): skipped
  - clips with a matching Premiere label colour (user-configurable): skipped
"""
from __future__ import annotations

COLOUR = "colour"
COLOUR_WARP = "colour+warp"
SKIP = "skip"
JPEG_EXTS = {"jpg", "jpeg", "jpe", "jfif"}   # the user's rule: JPEG photos are never coloured

_SYNTHETIC_HINTS = [
    ("adjustment layer", "adjustment layer"),
    ("color matte", "colour matte"),
    ("colour matte", "colour matte"),
    ("black video", "black video"),
    ("transparent video", "transparent video"),
    ("bars and tone", "bars and tone"),
    ("graphic", "graphic/title"),
    ("title", "title"),
]

# Premiere label-colour integer codes (from the QE / ExtendScript API).
# These are the default label colours; custom label names map to these codes.
PREMIERE_LABEL_NAMES = {
    0: "No Label",
    1: "Violet",
    2: "Iris",
    3: "Caribbean",
    4: "Lavender",
    5: "Cerulean",
    6: "Forest",
    7: "Rose",
    8: "Mango",
    9: "Purple",
    10: "Blue",
    11: "Teal",
    12: "Magenta",
    13: "Tan",
    14: "Green",
    15: "Brown",
    16: "Yellow",
}
# Reverse mapping name -> code (lowercase)
_LABEL_BY_NAME = {v.lower(): k for k, v in PREMIERE_LABEL_NAMES.items()}


def parse_skip_keywords(raw: str) -> list[str]:
    """'logo, title, lyrics' -> ['logo', 'title', 'lyrics']"""
    return [w.strip().lower() for w in raw.split(",") if w.strip()]


def label_code_for(name: str) -> int | None:
    """'Violet' -> 1, 'violet' -> 1, '' or unknown -> None"""
    return _LABEL_BY_NAME.get((name or "").lower())


def classify(clip: dict, skip_keywords: list[str] | None = None,
             skip_label_code: int | None = None) -> tuple[str, str]:
    """Returns (action, reason).

    skip_keywords: lowercase substrings to match against the clip's filename.
    skip_label_code: Premiere label colour integer; clips with this label are skipped.
    """
    if clip.get("piName") is None:
        return SKIP, "no project item (unknown clip type)"
    if clip.get("isMGT") is True:
        return SKIP, "Essential Graphics / MOGRT"

    # Label-colour skip (checked early so graphics can be skipped by label too)
    if skip_label_code is not None and clip.get("labelColor") == skip_label_code:
        label_name = PREMIERE_LABEL_NAMES.get(skip_label_code, str(skip_label_code))
        return SKIP, f"label colour {label_name!r} (skip list)"

    # Filename keyword skip
    if skip_keywords:
        name_lower = (clip.get("mediaPath") or clip.get("name") or "").lower()
        for kw in skip_keywords:
            if kw and kw in name_lower:
                return SKIP, f"filename contains skip keyword {kw!r}"

    if clip.get("isMulticam") is True:
        return COLOUR, "multicam clip"
    if clip.get("isSequence") is True:
        return COLOUR_WARP, "nested sequence"
    if clip.get("mediaPath"):
        if str(clip["mediaPath"]).lower().rsplit(".", 1)[-1] in JPEG_EXTS:
            return SKIP, "JPEG photo"
        return COLOUR, "media clip"
    blob = " ".join(str(clip.get(k) or "") for k in ("name", "piName", "columns")).lower()
    for hint, label in _SYNTHETIC_HINTS:
        if hint in blob:
            return SKIP, f"no media file ({label})"
    return SKIP, "no media file (title / adjustment layer / matte / generated)"
