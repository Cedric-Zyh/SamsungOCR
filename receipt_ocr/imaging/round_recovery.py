"""Image-only round-border proposals and bounded alternate ring samplers."""
import cv2
import numpy as np

from .ellipse import _fit_ellipse_annulus
from .round_rim import _chroma


def _border_support(strength, geometry, level):
    (cx, cy), (aa, bb), angle = geometry[0][2]
    theta = np.linspace(0, 2 * np.pi, 720, endpoint=False)
    co, si = np.cos(np.deg2rad(angle)), np.sin(np.deg2rad(angle))
    x = aa / 2 * np.cos(theta) * co - bb / 2 * np.sin(theta) * si
    y = aa / 2 * np.cos(theta) * si + bb / 2 * np.sin(theta) * co
    fractions = np.array([.985, 1, 1.015, 1.07, 1.13, 1.19])[:, None]
    sampled = cv2.remap(strength, (cx + fractions * x).astype(np.float32),
                        (cy + fractions * y).astype(np.float32), cv2.INTER_LINEAR,
                        borderMode=cv2.BORDER_CONSTANT, borderValue=0)
    ridge = sampled[:3].max(axis=0)
    coverage = float((ridge > max(5, level * .35)).mean())
    outside = float(np.clip(sampled[3:].mean() / max(level, 1), 0, 1))
    signal = float(np.clip(ridge / max(level, 1), 0, 1).mean())
    return dict(coverage=coverage, outside_ink=outside,
                score=.7 * coverage + .3 * signal - .3 * outside)


def round_border_candidates(image, color):
    """Keep at most two supported borders corroborated at several ink levels.

    Thresholds locate geometry only. None of these masks becomes OCR ink.
    A rectangular contour, a faint isolated glyph or an outer ghost cannot
    qualify solely by yielding a low least-squares ellipse residual.
    """
    strength = _chroma(image, color)
    colored = strength[strength > 5]
    if colored.size < 200:
        return []
    level = float(np.quantile(colored, .9))
    clusters = []
    for fraction in (.35, .55, .75, .85, .93):
        geometry = _fit_ellipse_annulus((strength > max(5, level * fraction)).astype(np.uint8) * 255)
        if geometry is None:
            continue
        center, axes, _ = geometry[0][2]
        radius = min(axes) / 2
        if radius < 30 or max(axes) > min(axes) * 1.28:
            continue
        cluster = next((item for item in clusters
                        if np.linalg.norm(np.subtract(center, item['geometry'][0][2][0])) < radius * .018
                        and np.max(np.abs(np.subtract(sorted(axes), sorted(item['geometry'][0][2][1]))))
                        < radius * .04), None)
        if cluster is None:
            clusters.append(dict(geometry=geometry, thresholds=[fraction],
                                 support=_border_support(strength, geometry, level)))
        else:
            cluster['thresholds'].append(fraction)
    qualified = [item for item in clusters if len(item['thresholds']) >= 2
                 and item['support']['coverage'] >= .85 and item['support']['outside_ink'] <= .25]
    return sorted(qualified, key=lambda item: item['support']['score'], reverse=True)[:2]


def round_recovery_maps(geometry, mode):
    """Retain natural letter proportions and one complete revolution."""
    if mode not in {'radial', 'normal', 'normal_deep'}:
        raise ValueError('未知圆章展开方式')
    (cx, cy), (aa, bb), angle = geometry[0][2]
    a, b = aa / 2, bb / 2
    co, si = np.cos(np.deg2rad(angle)), np.sin(np.deg2rad(angle))
    start = np.arctan2(co / b, si / a)
    outer, inner = (.96, .34) if mode == 'normal_deep' else (.94, .44)
    dense = np.linspace(start, start + 2 * np.pi, 12001)
    x = a * np.cos(dense) * co - b * np.sin(dense) * si
    y = a * np.cos(dense) * si + b * np.sin(dense) * co
    distance = np.r_[0, np.cumsum(np.hypot(np.diff(x), np.diff(y)))]
    width = max(1200, min(3600, round(distance[-1] * (outer + inner) / 2)))
    theta = (np.linspace(start, start + 2 * np.pi, width, endpoint=False) if mode == 'radial'
             else np.interp(np.linspace(0, distance[-1], width, endpoint=False), distance, dense))
    x = cx + a * np.cos(theta) * co - b * np.sin(theta) * si
    y = cy + a * np.cos(theta) * si + b * np.sin(theta) * co
    height = max(96, round((outer - inner) * min(a, b)))
    if mode == 'radial':
        fraction = np.linspace(outer, inner, height)[:, None]
        mx, my = cx + (x - cx) * fraction, cy + (y - cy) * fraction
    else:
        nx = np.cos(theta) / a * co - np.sin(theta) / b * si
        ny = np.cos(theta) / a * si + np.sin(theta) / b * co
        norm = np.hypot(nx, ny)
        depth = np.linspace((1 - outer) * min(a, b), (1 - inner) * min(a, b), height)[:, None]
        mx, my = x - depth * nx / norm, y - depth * ny / norm
    return mx.astype(np.float32), my.astype(np.float32)
