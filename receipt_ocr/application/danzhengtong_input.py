"""Prepare the signing area for the single-document date scene."""
import math
from pathlib import Path
from tempfile import TemporaryDirectory

from PIL import Image

from ..domain.documents.layout import signature_footer_evidence
from ..domain.ocr import TextObservation
from ..domain.parsing import normalize_text, parse_date, parse_fields
from ..domain.remote_tasks import uses_signing_area as uses_signing_area


def _valid_anchor(y) -> bool:
    return isinstance(y, (int, float)) and math.isfinite(y) and .35 <= y <= .90


def _recognize_layout(clean_path, recognizer):
    from ..providers.catalog import default_backend
    from ..providers.model_manager import local_model_manager
    from ..providers.text import default_text_recognizer
    from ..runtime.scope import provider_scope

    backend = default_backend()
    reader = recognizer if recognizer is not None else default_text_recognizer()
    with local_model_manager.activity(), provider_scope({backend}):
        return reader.recognize(clean_path, backend=backend)


def locate_signing_area(clean_path: str | Path, *, anchor_y=None, rows=(), recognizer=None
                        ) -> tuple[float, str, list[TextObservation]]:
    """Reuse verified layout evidence or read the layout locally before upload."""
    rows = rows or _recognize_layout(clean_path, recognizer)
    if not _valid_anchor(anchor_y):
        anchor = signature_footer_evidence(rows)['anchor']
        anchor_y = anchor.y if anchor is not None else None
    if not _valid_anchor(anchor_y):
        raise ValueError('未能定位签章要求或签收表格，无法裁剪单证通日期识别图片')
    # The printed due date stays local and can serve as comparison evidence.
    header_rows = [row for row in rows if row.y < anchor_y and row.confidence >= .80]
    required = parse_date(parse_fields(header_rows).get('要求到货', ''))
    return anchor_y, required.isoformat() if required is not None else '', header_rows


def _label_rect(image, unit, shipping_address):
    width, height = image.size
    glyph_height = unit.height * height
    x_start = round(unit.x * width)
    left = max(0, round(x_start - .15 * glyph_height))
    top = max(0, math.floor((unit.y - .002) * height))
    bottom = min(height, math.ceil((unit.y + unit.height + .002) * height))
    if ''.join(unit.text.split()) == '发货单位':
        right = min(width, math.ceil((unit.x + unit.width) * width + .10 * glyph_height))
        return left, top, right, bottom

    # When Paddle joins the label and value, use the identically printed
    # four-character label on the next row to estimate the glyph boundary.
    label_width = shipping_address.width * width if shipping_address else 3.6 * glyph_height
    approximate_end = x_start + label_width
    start = max(left, round(approximate_end - .25 * glyph_height))
    end = min(width, round(approximate_end + .55 * glyph_height))
    if end <= start:
        return None
    ink = image.crop((start, top, end, bottom)).convert('L').point(
        lambda pixel: 255 if pixel < 170 else 0, mode='1')
    columns, _ = ink.getprojection()
    projection = ''.join(map(str, columns))
    gap = max(projection.split('1'), key=len)
    if len(gap) < max(2, round(.12 * glyph_height)):
        return None
    # Take the center of the blank interval so no pixels from the value
    # are copied into the composed image.
    return left, top, start + projection.index(gap) + len(gap) // 2, bottom


def _receiving_context(image, rows):
    """Select the receiving address/contact band and the shipping-unit label."""
    width, height = image.size
    labels = [(normalize_text(row.text), row) for row in rows
              if 0 <= row.x < .23 and 0 < row.height < .04 and row.width > 0]
    address = next((row for name, row in labels if name.startswith(('收货地址', '收le址'))), None)
    unit = next((row for name, row in labels if name.startswith('发货单位')
                 and (address is None or row.y > address.y + address.height)), None)
    shipping_address = next((row for name, row in labels if name == '发货地址' and unit is not None
                             and 0 < row.y - unit.y < .045 and abs(row.x - unit.x) < .025), None)
    parts = []
    if address is not None:
        top = max(0, math.floor((address.y - .004) * height))
        # Keep address continuations and the contact line between the two
        # labels, including contact rows that don't start with a printed label.
        end = (unit.y - .002 if unit is not None and unit.y - address.y <= .16
               else address.y + address.height + .004)
        parts.append((0, top, width, min(height, math.ceil(end * height))))
    if unit is not None:
        label = _label_rect(image, unit, shipping_address)
        if label is not None:
            parts.append(label)
    return parts


def prepare_signing_area(clean_path: str | Path, directory: str | Path, anchor_y: float, *, rows=()) -> tuple[Path, dict]:
    """Compose the upload and record where its strips came from on the page."""
    with Image.open(clean_path) as image:
        # Keep the requirement line intact, and keep everything underneath the
        # table because handwritten dates can be far below the printed cell.
        top = max(1, math.floor((anchor_y - .007) * image.height))
        directory = Path(directory)
        context = _receiving_context(image, rows)
        footer = (0, top, image.width, image.height)
        destination = directory / f"signing-area-{top}{'-context' if context else ''}.png"
        layout = {'width': image.width, 'height': image.height, 'pieces': []}
        if context:
            gap = max(4, round(image.height * .004))
            parts = [*context, footer]
            height = sum(bottom - start for _, start, _, bottom in parts) + gap * len(context)
            upload = Image.new(image.mode, (image.width, height), 'white')
            y = 0
            for part in parts:
                crop = image.crop(part)
                upload.paste(crop, (part[0], y))
                layout['pieces'].append([*part, y])
                y += crop.height + gap
        else:
            upload = image.crop(footer)
            layout['pieces'].append([*footer, 0])
        directory.mkdir(parents=True, exist_ok=True)
        with TemporaryDirectory(dir=directory) as temporary:
            pending = Path(temporary) / 'signing-area.png'
            upload.save(pending)
            pending.replace(destination)
    return destination, layout
