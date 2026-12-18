"""Decide what happens to each clip on the new stage's timeline.

Input is one clip dict from AS.surveySequence (jsx). Rules agreed with the user:
  - nested sequence (not multicam): Lumetri Auto + Warp Stabilizer
  - multicam clip:                 Lumetri Auto only
  - clip with a media file (video, PNG/TIFF stills): Lumetri Auto
  - JPEG photos (.jpg/.jpeg): skipped
  - titles, Essential Graphics/MOGRTs, Legacy Titles, adjustment layers,
    colour mattes, black video: skipped. In Premiere these have no media file
    on disk, which is how they are told apart from real footage.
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


def classify(clip: dict) -> tuple[str, str]:
    """Returns (action, reason)."""
    if clip.get("piName") is None:
        return SKIP, "no project item (unknown clip type)"
    if clip.get("isMGT") is True:
        return SKIP, "Essential Graphics / MOGRT"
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
