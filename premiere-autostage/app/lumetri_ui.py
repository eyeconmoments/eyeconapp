"""Finding the Lumetri Color panel's "Auto" button on screen.

Premiere hides its buttons from Windows accessibility, and Windows OCR can't
read the thin grey text inside Lumetri's rounded "Auto" / "Reset" buttons. It
does read the plain labels around them reliably, so:

  1. OCR finds the "Input LUT" label and the "Intensity" label below it
     (both only appear with Basic Correction expanded);
  2. in the strip between them we look for the two rounded button outlines
     by shape: closed rings, wide and short, side by side, same size;
  3. the left one is Auto (Reset is on its right). Each button is also OCR'd
     on its own, enlarged and inverted, to confirm the word when possible.

Everything is measured relative to the label text height, so it works at any
display scaling and on any monitor. No fixed coordinates.
"""
from __future__ import annotations

from dataclasses import dataclass, field


@dataclass
class Box:
    left: int
    top: int
    right: int
    bottom: int

    @property
    def w(self):
        return self.right - self.left + 1

    @property
    def h(self):
        return self.bottom - self.top + 1

    @property
    def center(self):
        return (self.left + self.right) // 2, (self.top + self.bottom) // 2

    def shift(self, dx, dy):
        return Box(self.left + dx, self.top + dy, self.right + dx, self.bottom + dy)


@dataclass
class AutoButton:
    box: Box                 # screen coordinates
    reset_box: Box | None
    anchor: str              # which labels located it
    confirmed_text: list = field(default_factory=list)  # OCR words read inside the buttons

    @property
    def click_point(self):
        return self.box.center


def _components(mask, w, h):
    """8-connected components of a boolean mask (list of rows). Returns (Box, pixel count)."""
    seen = bytearray(w * h)
    out = []
    for y0 in range(h):
        row = mask[y0]
        for x0 in range(w):
            if not row[x0] or seen[y0 * w + x0]:
                continue
            stack = [(x0, y0)]
            seen[y0 * w + x0] = 1
            l = r = x0
            t = b = y0
            n = 0
            while stack:
                x, y = stack.pop()
                n += 1
                l, r, t, b = min(l, x), max(r, x), min(t, y), max(b, y)
                for dy in (-1, 0, 1):
                    yy = y + dy
                    if yy < 0 or yy >= h:
                        continue
                    mrow = mask[yy]
                    for dx in (-1, 0, 1):
                        xx = x + dx
                        if 0 <= xx < w and mrow[xx] and not seen[yy * w + xx]:
                            seen[yy * w + xx] = 1
                            stack.append((xx, yy))
            out.append((Box(l, t, r, b), n))
    return out


def find_pills(img, text_h: int) -> list[Box]:
    """Rounded-rectangle button outlines in a PIL image (image coordinates)."""
    g = img.convert("L")
    w, h = g.size
    px = list(g.getdata())
    bg = sorted(px)[len(px) // 2]          # median = panel background
    thr = bg + 30
    mask = [[px[y * w + x] > thr for x in range(w)] for y in range(h)]
    pills = []
    for box, n in _components(mask, w, h):
        if not (1.5 * text_h <= box.h <= 5 * text_h):
            continue
        if not (2.0 * box.h <= box.w <= 8 * box.h):
            continue
        perimeter = 2 * (box.w + box.h)
        if n < 0.5 * perimeter:            # an outline (normal) or a filled pill (mouse hovering)
            continue
        pills.append(box)
    return sorted(pills, key=lambda b: b.left)


def _pair(pills: list[Box]):
    """Two buttons side by side, same size, same row: (left, right) or None."""
    best = None
    for i, a in enumerate(pills):
        for b in pills[i + 1:]:
            same_row = abs(a.center[1] - b.center[1]) <= max(2, a.h // 4)
            same_size = abs(a.w - b.w) <= max(4, a.w // 5) and abs(a.h - b.h) <= max(2, a.h // 5)
            gap = b.left - a.right
            if same_row and same_size and 0 <= gap <= a.w:
                if best is None or a.w * a.h > best[0].w * best[0].h:
                    best = (a, b)
    return best


def _norm(s: str) -> str:
    return "".join(ch for ch in s.lower() if ch.isalnum())


BELOW_LABELS = ("intensity", "color", "colour", "white", "temperature",
                 "tone", "saturation", "vibrance", "output", "hdr", "exposure")


def locate_auto(img, origin, words, ocr_reader=None) -> AutoButton | None:
    """img: screenshot (PIL) whose top-left is at screen `origin`; words: OCR words
    (screen coordinates) of that screenshot. ocr_reader(img, origin, upscale) -> words,
    optional, used only to confirm the button text.

    The bottom anchor is the first label under "Input LUT" in the same column:
    normally "Intensity", but that label is greyed out (and unreadable) when the
    clip's Lumetri is at default values, so "Color" / "White Balance" also work.
    Likewise "Reset" is greyed out then, so a single Auto button is accepted."""
    ox, oy = origin

    # Find the "Input LUT" label — the word "Input" on a line that contains "lut".
    # Fallback: "LUT" word on a line containing "input", or any word on such a line.
    inputs = [x for x in words if _norm(x.text) == "input" and "lut" in x.line.lower()]
    if not inputs:
        inputs = [x for x in words if _norm(x.text) == "lut" and "input" in x.line.lower()]
    if not inputs:
        # Any word on a line that contains both "input" and "lut" — use leftmost per line.
        seen: set[str] = set()
        for x in sorted(words, key=lambda w: w.left):
            if "input" in x.line.lower() and "lut" in x.line.lower() and x.line not in seen:
                inputs.append(x)
                seen.add(x.line)

    # Also try "Basic Correction" header as anchor when "Input LUT" can't be found
    basics = []
    if not inputs:
        for x in words:
            if _norm(x.text) in ("basic", "basiccorrection") or (
                    "basic" in x.line.lower() and "correction" in x.line.lower()):
                basics.append(x)

    candidates = []
    for a in list(inputs) + basics:
        below = [b for b in words
                 if any(_norm(b.text).startswith(k) for k in BELOW_LABELS)
                 and abs(b.left - a.left) <= 3 * a.height
                 and 0 < b.top - (a.top + a.height) <= 16 * a.height]
        if below:
            b = min(below, key=lambda w: w.top)
            candidates.append((a, b))
    for a, b in sorted(candidates, key=lambda ab: -ab[0].left):  # rightmost first = Lumetri panel
        text_h = max(a.height, 6)
        left = a.left - 2 * text_h
        right = min(img.width + ox, a.left + 40 * text_h)
        top = a.top + a.height + 1
        bottom = b.top - 1
        strip = img.crop((left - ox, top - oy, right - ox, bottom - oy))
        pills = find_pills(strip, text_h)
        pair = _pair(pills)
        if pair:
            auto, reset = (p.shift(left, top) for p in pair)
            how = "Input LUT / " + b.text + " labels, Auto + Reset buttons"
        elif pills:
            # Only one button visible (Reset is greyed out when values are at default).
            # It is Auto only if it starts right after the "Input LUT" label, as Auto does;
            # Reset sits a whole button-width further right, so it can never be taken for Auto.
            lut = [x for x in words if _norm(x.text) == "lut" and abs(x.top - a.top) <= a.height]
            label_right = max([x.left + x.width for x in lut] + [a.left + a.width])
            p0 = pills[0].shift(left, top)
            if abs(p0.left - label_right) > 0.5 * p0.w:
                continue
            auto, reset = p0, None
            how = "Input LUT / " + b.text + " labels, Auto button only (Reset greyed out)"
        else:
            continue
        found = AutoButton(auto, reset, how)
        if ocr_reader:
            from PIL import ImageOps
            for box in (auto, reset):
                if box is None:
                    continue
                crop = img.crop((box.left - ox + 2, box.top - oy + 2, box.right - ox - 1, box.bottom - oy - 1))
                crop = ImageOps.invert(ImageOps.autocontrast(crop.convert("L"))).convert("RGB")
                try:
                    found.confirmed_text.append(" ".join(w.text for w in ocr_reader(crop, (0, 0), 4.0)))
                except Exception as e:  # confirmation is a bonus, never fatal
                    found.confirmed_text.append(f"<ocr error {e}>")
        return found

    # Fallback: use the "Auto" and "Reset" OCR word positions directly.
    # Premiere 2025 OCR reads these words inside the pill buttons, so their bounding
    # boxes give us the click targets even when pill outlines aren't visible.
    auto_words = [x for x in words if _norm(x.text) == "auto"]
    reset_words = [x for x in words if _norm(x.text) == "reset"]
    for aw in auto_words:
        matching_reset = [r for r in reset_words
                          if abs(r.top - aw.top) <= max(4, aw.height // 2)
                          and 0 < r.left - aw.left <= 5 * max(aw.width, aw.height)]
        rw = min(matching_reset, key=lambda r: r.left) if matching_reset else None
        pad = max(4, aw.height // 2)
        auto_box = Box(aw.left - pad, aw.top - pad,
                       aw.left + aw.width + pad, aw.top + aw.height + pad)
        if rw:
            reset_box = Box(rw.left - pad, rw.top - pad,
                            rw.left + rw.width + pad, rw.top + rw.height + pad)
            return AutoButton(auto_box, reset_box, "OCR 'Auto'/'Reset' word positions")
        # Accept lone Auto only when it's on the right half of the window (Lumetri side)
        if aw.left >= ox + img.width // 4:
            return AutoButton(auto_box, None, "OCR 'Auto' word position (Reset not visible)")


    # Last resort: scan the right half of the image for pill pairs, confirm "Auto" via OCR.
    # Lumetri Color panel is always on the right side of the Premiere window.
    if ocr_reader:
        right_half = img.crop((img.width // 2, 0, img.width, img.height))
        all_pills = find_pills(right_half, 10)
        # Shift pill coordinates back to full-image space
        all_pills = [p.shift(img.width // 2, 0) for p in all_pills]
        pair = _pair(all_pills)
        if pair:
            auto_box, reset_box = (p.shift(ox, oy) for p in pair)
            # Confirm the left button reads "Auto" — only accept with positive OCR confirmation
            try:
                from PIL import ImageOps
                lp = pair[0]
                crop = img.crop((lp.left + 2, lp.top + 2, lp.right - 1, lp.bottom - 1))
                crop = ImageOps.invert(ImageOps.autocontrast(crop.convert("L"))).convert("RGB")
                txt_words = ocr_reader(crop, (0, 0), 4.0)
                txt = " ".join(w.text for w in txt_words).lower()
                if "auto" in txt:
                    return AutoButton(auto_box, reset_box, "blind pill scan (right half)")
            except Exception:
                pass
    return None
