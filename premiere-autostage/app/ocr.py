"""Text recognition with the OCR engine built into Windows 10/11 (no install).

Used to find Premiere UI text that Windows accessibility can't see, such as the
Lumetri "Auto" button and Warp Stabilizer's "Analyzing / Stabilizing" banner.
"""
from __future__ import annotations

import asyncio
from dataclasses import dataclass


@dataclass
class Word:
    text: str
    left: int     # screen coordinates, physical pixels
    top: int
    width: int
    height: int
    line: str     # the whole line the word belongs to

    @property
    def center(self):
        return self.left + self.width // 2, self.top + self.height // 2


class OcrUnavailable(Exception):
    pass


_engine = None


def _get_engine():
    global _engine
    if _engine is None:
        try:
            from winrt.windows.media.ocr import OcrEngine
            from winrt.windows.globalization import Language
        except Exception as e:  # pragma: no cover - Windows only
            raise OcrUnavailable(f"Windows OCR libraries not available: {e}")
        eng = None
        try:
            eng = OcrEngine.try_create_from_language(Language("en-US"))
        except Exception:
            eng = None
        if eng is None:
            eng = OcrEngine.try_create_from_user_profile_languages()
        if eng is None:
            raise OcrUnavailable("Windows has no OCR language installed (add English in "
                                 "Settings > Time & language > Language).")
        _engine = eng
    return _engine


async def _recognize(img):
    from winrt.windows.graphics.imaging import SoftwareBitmap, BitmapPixelFormat, BitmapAlphaMode
    from winrt.windows.storage.streams import DataWriter
    rgba = img.convert("RGBA")
    r, g, b, a = rgba.split()
    from PIL import Image
    bgra = Image.merge("RGBA", (b, g, r, a)).tobytes()
    writer = DataWriter()
    writer.write_bytes(bgra)
    buf = writer.detach_buffer()
    try:
        bmp = SoftwareBitmap.create_copy_from_buffer(buf, BitmapPixelFormat.BGRA8, img.width, img.height)
    except TypeError:
        bmp = SoftwareBitmap.create_copy_from_buffer(buf, BitmapPixelFormat.BGRA8, img.width, img.height,
                                                     BitmapAlphaMode.PREMULTIPLIED)
    return await _get_engine().recognize_async(bmp)


def read_words(img, origin=(0, 0), upscale: float = 2.0) -> list[Word]:
    """OCR a PIL image. `origin` is the screen position of the image's top-left,
    so returned word boxes are in screen coordinates. Premiere's UI text is small,
    so the image is enlarged first (keeping within the engine's size limit)."""
    from PIL import Image
    eng = _get_engine()
    limit = int(getattr(eng, "max_image_dimension", 0) or 10000)
    scale = max(1.0, min(upscale, limit / max(img.width, img.height)))
    work = img if scale == 1.0 else img.resize((int(img.width * scale), int(img.height * scale)),
                                               Image.LANCZOS)
    result = asyncio.run(_recognize(work))
    words = []
    for line in result.lines:
        for w in line.words:
            br = w.bounding_rect
            words.append(Word(w.text,
                              int(origin[0] + br.x / scale), int(origin[1] + br.y / scale),
                              max(1, int(br.width / scale)), max(1, int(br.height / scale)),
                              line.text))
    return words
