import sys, pathlib
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

from PIL import Image, ImageDraw
from app.ocr import Word
from app.lumetri_ui import locate_auto


def panel(scale=1.0):
    """A fake Lumetri Basic Correction area: labels plus two rounded outline buttons."""
    s = lambda v: int(v * scale)
    img = Image.new("RGB", (s(300), s(140)), (35, 35, 35))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle((s(80), s(45), s(160), s(68)), radius=s(11), outline=(150, 150, 150), width=max(1, s(1)))
    d.rounded_rectangle((s(168), s(45), s(248), s(68)), radius=s(11), outline=(150, 150, 150), width=max(1, s(1)))
    d.rectangle((s(100), s(53), s(120), s(60)), fill=(140, 140, 140))  # stand-in for the "Auto" text
    words = [Word("Input", s(25), s(13), s(24), s(10), "Input LUT None"), Word("LUT", s(52), s(13), s(18), s(10), "Input LUT None"),
             Word("Intensity", s(25), s(80), s(42), s(10), "Intensity")]
    return img, words


def test_finds_auto_left_of_reset():
    img, words = panel()
    r = locate_auto(img, (0, 0), words)
    assert r is not None
    assert r.box.left < r.reset_box.left
    assert 110 <= r.click_point[0] <= 130 and 50 <= r.click_point[1] <= 62


def test_scaled_and_offset_monitor():
    img, words = panel(1.5)
    words = [Word(w.text, w.left + 1920, w.top + 100, w.width, w.height, w.line) for w in words]
    r = locate_auto(img, (1920, 100), words)
    assert r is not None
    x, y = r.click_point
    assert 1920 + 165 <= x <= 1920 + 195 and 100 + 75 <= y <= 100 + 95


def test_no_buttons_when_collapsed():
    img = Image.new("RGB", (300, 140), (35, 35, 35))
    assert locate_auto(img, (0, 0), [Word("Basic", 10, 10, 20, 9, "Basic Correction")]) is None


def test_reset_greyed_and_intensity_unreadable():
    img, words = panel()
    d = ImageDraw.Draw(img)
    d.rectangle((166, 43, 250, 70), fill=(35, 35, 35))  # Reset outline invisible
    words = [words[0], Word("Color", 25, 110, 24, 10, "Color")]  # no "Intensity" from OCR
    r = locate_auto(img, (0, 0), words)
    assert r is not None and r.reset_box is None
    assert 110 <= r.click_point[0] <= 130


def test_hovered_auto_is_filled():
    img, words = panel()
    ImageDraw.Draw(img).rounded_rectangle((80, 45, 160, 68), radius=11, fill=(90, 90, 90), outline=(170, 170, 170))
    r = locate_auto(img, (0, 0), words)
    assert r is not None and 110 <= r.click_point[0] <= 130


def test_lone_reset_is_never_auto():
    img, words = panel()
    ImageDraw.Draw(img).rectangle((78, 43, 162, 70), fill=(35, 35, 35))  # Auto invisible, Reset visible
    words = words + [Word("LUT", 52, 13, 18, 10, "Input LUT None")]
    assert locate_auto(img, (0, 0), words) is None
