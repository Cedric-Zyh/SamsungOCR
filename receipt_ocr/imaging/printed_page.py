"""Suppress colored stamp ink in OCR input images."""

import numpy as np
from PIL import Image
from receipt_ocr.runtime.image_processing import timed_image

from .io import _decode_image_data, _read_image


@timed_image('denoise', '去噪与干扰清理')
def suppress_stamp_color(image, *, red_only=False):
    """Lift bright chromatic ink and keep the dark cores of overlaid strokes."""
    rgb = np.asarray(image.convert('RGB'))
    lightest = rgb.max(axis=2).astype(np.float32)
    chroma = lightest - rgb.min(axis=2)
    chroma_weight = np.clip((lightest - 115) / 85, 0, 1)
    lifted = lightest + 1.6 * np.maximum(chroma - 3, 0) * chroma_weight
    # Map the bright end to paper white without stretching the dark tones.
    cleaned = lifted + np.maximum(lifted - 190, 0) * ((255 - 238) / (238 - 190))
    cleaned = np.clip(np.rint(cleaned), 0, 255).astype(np.uint8)
    if not red_only:
        return Image.fromarray(cleaned)

    # Keep blue pen strokes in color by modifying only red-dominant pixels.
    red = rgb[:, :, 0].astype(np.int16)
    red_ink = red - np.maximum(rgb[:, :, 1], rgb[:, :, 2]) > 3
    output = rgb.copy()
    output[red_ink] = cleaned[red_ink][:, None]
    return Image.fromarray(output)


def printed_page_image(source, *, source_bytes=None, red_only=False):
    # Use the same decoded coordinate frame as the original date/seal crops.
    frame = (_read_image(source) if source_bytes is None else
             _decode_image_data(np.frombuffer(source_bytes, dtype=np.uint8), source))
    if frame.ndim == 3:
        frame = frame[:, :, ::-1]  # Decoder supplies BGR.
    return suppress_stamp_color(Image.fromarray(frame), red_only=red_only)
