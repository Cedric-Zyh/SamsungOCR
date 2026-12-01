"""Prepare year/month/day slot views without recognizing them."""
from pathlib import Path
from PIL import Image

from receipt_ocr.imaging.printed_page import suppress_stamp_color

def _save_date_slot_views(
    source: str | Path,
    destination_dir: str | Path,
) -> dict[str, dict[str, Path]]:
    """Save auditable year and month/day views from the fixed date template.

    The Samsung form prints ``20 年 月 日`` around handwriting. Whole-line OCR
    often merges those glyphs with a stamp or the table border. These two
    overlapping views preserve the printed units while giving the recognizer
    enough horizontal context to avoid clipping a leading day digit.
    """
    destination = Path(destination_dir)
    destination.mkdir(parents=True, exist_ok=True)
    slots = {
        "year_full": (0.0, 0.52),
        # Context views used only when Server has already repeated one strict
        # full date across tight/wide geometries.  They retain the printed
        # units and the adjacent component so a handwritten ``9`` is not
        # mistaken for ``3`` by the overly wide generic month/day crop.
        "month_context": (0.36, 0.74),
        "day_context": (0.50, 0.985),
        # Handwriting may start immediately after the printed ``月`` and sit
        # farther left than the legacy digit-only slot. This view keeps the
        # handwritten day and right-hand unit while excluding most month ink.
        # It is used only behind a strict cross-model evidence prefilter.
        "day_digits_adaptive": (0.50, 0.80),
        # A thin handwritten month ``1`` is easily merged with the printed
        # ``月`` and following day. Preserve a digit-only audit view between
        # the printed year/month units; the two OCR models must still agree.
        "month_digits": (0.405, 0.515),
        "month_day": (0.30, 0.985),
        # The printed ``月`` and ``日`` delimit a stable day-only cell. Keep
        # enough padding for a narrow leading ``1`` without admitting either
        # printed unit, making a lost tens digit directly auditable.
        "day_digits": (0.66, 0.86),
        # Some scans place the printed ``日`` farther left.  This alternate
        # crop ends before that unit so connected ``16`` handwriting is not
        # classified together with the printed glyph. It is used only by the
        # missing-year-separator consensus route and needs four OCR cells.
        "day_digits_inner": (0.58, 0.78),
    }
    output: dict[str, dict[str, Path]] = {}
    with Image.open(source) as opened:
        rgb = opened.convert("RGB")
        clean_line = suppress_stamp_color(rgb)
        for name, (left, right) in slots.items():
            box = (
                round(rgb.width * left),
                0,
                round(rgb.width * right),
                rgb.height,
            )
            raw_crop = rgb.crop(box)
            clean_crop = clean_line.crop(box)
            raw_path = destination / f"date-slot-{name}-original.jpg"
            clean_path = destination / f"date-slot-{name}-max-channel.png"
            white_path = destination / f"date-slot-{name}-max-channel-white.png"
            line_clean_path = (
                destination / f"date-slot-{name}-max-channel-line-clean.png"
            )
            raw_crop.save(raw_path, quality=95)
            clean_crop.resize(
                (
                    max(180, clean_crop.width * 3),
                    max(96, clean_crop.height * 3),
                ),
                Image.Resampling.LANCZOS,
            ).save(clean_path)
            try:
                import cv2
                import numpy as np

                clean_array = np.asarray(clean_crop)
                ink = cv2.threshold(
                    clean_array,
                    0,
                    255,
                    cv2.THRESH_BINARY_INV | cv2.THRESH_OTSU,
                )[1]
                horizontal = cv2.morphologyEx(
                    ink,
                    cv2.MORPH_OPEN,
                    cv2.getStructuringElement(
                        cv2.MORPH_RECT,
                        (max(18, ink.shape[1] // 3), 2),
                    ),
                )
                line_clean = Image.fromarray(
                    cv2.bitwise_not(cv2.subtract(ink, horizontal))
                )
                line_clean.resize(
                    (
                        max(180, line_clean.width * 3),
                        max(96, line_clean.height * 3),
                    ),
                    Image.Resampling.LANCZOS,
                ).save(line_clean_path)
            except Exception:
                clean_crop.resize(
                    (
                        max(180, clean_crop.width * 3),
                        max(96, clean_crop.height * 3),
                    ),
                    Image.Resampling.LANCZOS,
                ).save(line_clean_path)
            _date_slot_white_canvas(clean_crop).save(white_path)
            output[name] = {
                "original": raw_path,
                "processed": clean_path,
                "line_clean": line_clean_path,
                "white_processed": white_path,
                "crop_first_white_processed": white_path,
            }
    return output


def _date_slot_white_canvas(image: Image.Image) -> Image.Image:
    """Standardize a small handwritten slot for OCR and visual review."""
    target_height = 180
    width = max(1, round(image.width * target_height / max(1, image.height)))
    normalized = image.resize((width, target_height), Image.Resampling.LANCZOS).convert(
        "RGB"
    )
    canvas = Image.new("RGB", (max(720, width + 160), 320), "white")
    canvas.paste(
        normalized,
        ((canvas.width - width) // 2, (canvas.height - target_height) // 2),
    )
    return canvas.resize(
        (canvas.width * 3, canvas.height * 3), Image.Resampling.LANCZOS
    )

