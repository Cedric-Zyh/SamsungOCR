"""On-demand round-ring recovery, preserving the original provider evidence."""
from copy import deepcopy
from hashlib import sha256
import math
import os
from pathlib import Path
from types import SimpleNamespace

import cv2
import numpy as np

from receipt_ocr.domain.parsing.parsing_seals import normalize_seal_text_strict
from receipt_ocr.domain.seal_name_terms import seal_name_terms
from receipt_ocr.domain.evidence_selection import inactive
from receipt_ocr.imaging.crops import _enlarge_seal
from receipt_ocr.imaging.ellipse import _save_ellipse_annulus_unwrapped
from receipt_ocr.imaging.round_recovery import round_border_candidates, round_recovery_maps
from receipt_ocr.imaging.round_rim import _chroma
from receipt_ocr.imaging.ring_company import save_company_ring_input
from receipt_ocr.imaging.ring_seam import save_ring_with_blank_seam
from receipt_ocr.imaging.unwrap import save_ring_text_band_preview
from receipt_ocr.imaging.working_images import read_cv, write_cv
from receipt_ocr.providers.paddle_runtime import variant_of
from receipt_ocr.runtime.scope import provider_allowed
from .orientation_geometry import _rotation_geometry
from ..postprocess.ring_text import reorder_ring_text

POLICY = 'round_company_consensus_v1'


def recovery_enabled():
    return os.getenv('SEAL_ROUND_RING_RECOVERY', 'auto').strip().lower() not in {
        'off', '0', 'false', 'no', 'disabled'}


def ring_identity(requirement):
    terms = seal_name_terms(requirement)
    if (terms['parse_status'] != 'parsed' or terms['unclassified'] or terms['identity_fields']
            or not terms['supported'] or len(terms['name']) < 6):
        return ''
    return terms['name']


def active_ring_texts(artifact):
    values = [artifact.get('unwrapped_text'), artifact.get('unwrapped_raw_text')]
    for read in artifact.get('reads', []):
        if read.get('channel') == 'ring' and read.get('matching') is not False:
            values.extend([read.get('text'), read.get('corrected_text')])
    return [str(value) for value in values if value]


def _complete(text, identity, *, exact=False):
    actual, expected = normalize_seal_text_strict(text), normalize_seal_text_strict(identity)
    return bool(expected and (len(actual) == len(expected) if exact else len(actual) >= len(expected))
                and expected in actual + actual)


def _path(directory, value, index):
    # Evidence URLs and names resolve only within this stamp's current output folder.
    name = str(value or '').rsplit('/', 1)[-1]
    if (not name.startswith(f'seal-{index}-') or '\\' in name or '?' in name or '#' in name):
        return None
    path = Path(directory) / name
    return path if path.is_file() else None


def _native_pixels(artifact, directory, index, prefix):
    for key in ('original_url', 'ring_input_url', 'ring_input_source_url', 'ring_input_mask_url'):
        value = artifact.get(key)
        if value and ((prefix and not str(value).startswith(prefix.rstrip('/') + '/'))
                      or _path(directory, value, index) is None):
            return None
    original = (_path(directory, artifact.get('original_url'), index)
                or _path(directory, f'seal-{index}-original.png', index))
    masked = (_path(directory, artifact.get('ring_input_url'), index)
              or _path(directory, artifact.get('ring_input_name'), index))
    intact = (_path(directory, artifact.get('ring_input_source_url'), index)
              or _path(directory, artifact.get('ring_input_source_name'), index) or masked)
    if original is None or masked is None or intact is None:
        return None
    raw, image, reference = read_cv(original), read_cv(masked), read_cv(intact)
    if raw is None or image is None or reference is None or image.shape != reference.shape:
        return None
    color = artifact['color']
    strength = _enlarge_seal(_chroma(raw, color))
    orientation = artifact.get('orientation') or {}
    rotations = orientation.get('rotation_steps')
    if rotations is None:
        if orientation.get('applied_rotation') or orientation.get('angle'):
            return None
        rotations = []
    for angle in rotations:
        if not isinstance(angle, (int, float)) or not math.isfinite(angle):
            return None
        h, w = strength.shape
        matrix, width, height = _rotation_geometry(w, h, angle)
        strength = cv2.warpAffine(strength, matrix, (width, height),
                                  flags=cv2.INTER_CUBIC, borderValue=0)
    if strength.shape != image.shape[:2]:
        return None
    intact_strength = strength.copy()
    mask_path = _path(directory, artifact.get('ring_input_mask_url'), index)
    if not mask_path and not prefix and any(
            entry.get('id') == f'seal-{index}:type-mask' and entry.get('name') == 'type-mask'
            for entry in artifact.get('inputs', [])):
        # Temporary runs have no public URLs. Resolve only the registered mask
        # for this physical stamp, never infer one from a nearby crop.
        mask_path = _path(directory, f'seal-{index}-type-mask.png', index)
    if mask_path:
        coverage = read_cv(mask_path, cv2.IMREAD_GRAYSCALE)
        if coverage is None or coverage.shape != strength.shape:
            return None
        strength[coverage > 0] = 0
    elif artifact.get('ring_input_box') or artifact.get('ring_input_polygons'):
        return None  # A missing mask must never restore the covered centre row.
    # Later verified number masks may add covered pixels after the type mask.
    # Preserve those exact white pixels too, in the same checked frame.
    strength[np.all(image == 255, axis=2) & (_chroma(reference, color) > 5)] = 0
    small = cv2.resize(strength, (180, 180))
    current = cv2.resize(_chroma(image, color), (180, 180))
    if min(float(small.std()), float(current.std())) < 1:
        return None
    correlation = float(np.corrcoef(small.ravel(), current.ravel())[0, 1])
    if not math.isfinite(correlation) or correlation < .8:
        return None
    gray = (255 - np.clip(strength * 1.6, 0, 255)).astype(np.uint8)
    intact_gray = (255 - np.clip(intact_strength * 1.6, 0, 255)).astype(np.uint8)
    return reference, image, gray, intact_gray, correlation


def _adopt(artifact, selected, checks, identity):
    # Commit the new active evidence atomically; a failed optional branch must
    # never leave the original ring superseded without a replacement.
    original_artifact = artifact
    artifact = deepcopy(artifact)
    recovery = artifact['round_ring_recovery']
    identifier = selected['input_id']
    primary = {key: deepcopy(artifact.get(key)) for key in
               ('unwrapped_text', 'unwrapped_raw_text', 'unwrapped_url', 'unwrap_texts', 'ring_reorder',
                'ring_geometry', 'ring_text_band_url', 'ring_border_url', 'ring_input_url',
                'ring_input_source_url', 'ring_input_name', 'ring_input_source_name', 'ring_input_operation')}
    recovery.update(status='adopted', reason='distinct_views_agree', selected_id=identifier,
                    selected_image_url=selected['image_url'], text=selected['text'], primary=primary,
                    agreeing_ids=[check['input_id'] for check in checks],
                    message='圆章校准后，多种展开均读到完整公司名称，已采用校准结果')
    for item in [*artifact.get('inputs', []), *artifact.get('reads', [])]:
        if item.get('channel') == 'ring':
            item.update(original_channel='ring', channel='ring_recovery_diagnostic', matching=False,
                        superseded_by=identifier)
    adopted_input = next(item for item in artifact['inputs'] if item['id'] == identifier)
    adopted_input.update(channel='ring', matching=True, label='圆章校准展开（已采用）')
    adopted_read = next(item for item in artifact['reads'] if item['input_id'] == identifier)
    adopted_read.update(channel='ring', matching=True, zone_label='校准后的公司环字')
    reorder = reorder_ring_text(selected['raw_text'], requirement=identity)
    artifact.update(unwrapped_text=reorder['text'], unwrapped_raw_text=selected['raw_text'],
                    unwrapped_url=selected['image_url'], unwrap_texts=[reorder['text']], ring_reorder=reorder,
                    ring_geometry=POLICY, ring_text_band_url=recovery['band_url'],
                    ring_border_url=recovery['border_url'], ring_input_url=recovery['input_url'],
                    ring_input_source_url=recovery['source_url'], ring_input_name=recovery['input_name'],
                    ring_input_source_name=recovery['source_name'],
                    ring_input_operation='圆章校准：保留原图章色笔画和已覆盖的章内区域，再沿边框展开环字')
    original_artifact.clear()
    original_artifact.update(artifact)
    return [reorder['text']]


def read_round_recovery(artifact, directory, index, prefix, *, reader, provider, requirement, region=None):
    """Only replace a deficient ring after distinct real images agree exactly.

    Central purpose/number fields are neither copied from the requirement nor
    changed here. Their existing same-stamp checks still decide the full seal.
    """
    if (not recovery_enabled() or variant_of(provider) != 'v6' or not provider_allowed(provider)
            or inactive(artifact)
            or artifact.get('shape_code') != 'round' or artifact.get('color') not in {'red', 'blue'}
            or artifact.get('region_id') != f'seal-{index}'
            or artifact.get('index', index) != index
            or artifact.get('provider') in {'qingtong', 'danzhengtong'}
            or (artifact.get('role') or getattr(region, 'role', '')) == '发货单位章'
            or artifact.get('multi_zone_layout') or artifact.get('double_border_layout')
            or artifact.get('rectangular_form_fields') or artifact.get('receiving_form')
            or (artifact.get('receiving_number') or {}).get('status') == 'conflict'
            or '商品付' in str(artifact.get('round_type_band_text') or '')):
        return []
    identity = ring_identity(requirement)
    if not identity or any(_complete(value, identity) for value in active_ring_texts(artifact)):
        return []
    pixels = _native_pixels(artifact, directory, index, prefix)
    if pixels is None:
        return []
    reference, image, gray, intact_gray, correlation = pixels
    borders = round_border_candidates(reference, artifact['color'])
    recovery = dict(policy=POLICY, status='not_adopted', reason='insufficient_border_support',
                    message='圆章边框证据不足，保留原展开结果', identity=identity,
                    alignment_correlation=correlation, candidates=[])
    artifact['round_ring_recovery'] = recovery
    if not borders:
        return []
    prefix = prefix.rstrip('/')
    url = lambda path: f'{prefix}/{path.name}' if prefix else ''
    def colored(pixels):
        result = np.full((*pixels.shape, 3), 255, np.uint8)
        result[:, :, (0, 1) if artifact['color'] == 'red' else (1, 2)] = pixels[:, :, None]
        return result
    native_input = Path(directory) / f'seal-{index}-round-recovery-input.png'
    native_source = Path(directory) / f'seal-{index}-round-recovery-source.png'
    if not write_cv(native_input, colored(gray)) or not write_cv(native_source, colored(intact_gray)):
        raise ValueError('圆章原图笔画校准图保存失败')
    recovery.update(input_url=url(native_input), source_url=url(native_source),
                    input_name=native_input.name, source_name=native_source.name)
    seen, accepted = {}, []
    for fit_index, border in enumerate(borders):
        geometry = border['geometry']
        for sampling in ('radial', 'normal', 'normal_deep'):
            name = f'seal-{index}-round-recovery-{fit_index}-{sampling}'
            destination = Path(directory) / f'{name}.png'
            mx, my = round_recovery_maps(geometry, sampling)
            guide = SimpleNamespace(annulus=geometry, source_shape=gray.shape, map_x=mx, map_y=my)
            _save_ellipse_annulus_unwrapped(gray, (_chroma(image, artifact['color']) > 5).astype(np.uint8) * 255,
                                            destination, single_line=True, ring_guide=guide, proportional=True)
            company = Path(directory) / f'{name}-company.png'
            if save_company_ring_input(destination, company):
                destination = company
            shifted = Path(directory) / f'{name}-seam.png'
            if save_ring_with_blank_seam(destination, shifted)['applied']:
                destination = shifted
            fingerprint = sha256(read_cv(destination).tobytes()).hexdigest()
            candidate = dict(input_id=f'{artifact["region_id"]}:round-recovery:{fit_index}:{sampling}',
                             image_url=url(destination), sampling=sampling, fit_index=fit_index,
                             thresholds=border['thresholds'], border_support=border['support'],
                             matching=False, status='completed')
            recovery['candidates'].append(candidate)
            if fingerprint in seen:
                candidate.update(status='duplicate', duplicate_of=seen[fingerprint])
                continue
            seen[fingerprint] = candidate['input_id']
            input_record = dict(
                id=candidate['input_id'], name=name, label='圆章校准候选（核对用）',
                channel='round_recovery_diagnostic', image_url=url(destination), ocr_input=True)
            artifact.setdefault('inputs', []).append(input_record)
            try:
                observations = reader.read_line(destination, provider=provider)
                if len(observations) != 1 or not observations[0].text:
                    candidate.update(status='empty', raw_text='', text='')
                    input_record['status'] = 'empty'
                    continue
                row = observations[0]
                raw, confidence = str(row.text), float(row.confidence)
                ordered = reorder_ring_text(raw, requirement=identity)['text']
                candidate.update(raw_text=raw, text=ordered,
                                 confidence=confidence if math.isfinite(confidence) else None)
                input_record['status'] = 'completed'
                artifact.setdefault('reads', []).append(dict(
                    id=candidate['input_id'] + ':0', input_id=candidate['input_id'],
                    region_id=artifact['region_id'], channel='round_recovery_diagnostic',
                    provider=provider, text=raw, confidence=candidate['confidence'],
                    image_url=url(destination), matching=False, zone_label='圆章校准候选（核对用）'))
                if not math.isfinite(confidence) or not .9 <= confidence <= 1 or not _complete(raw, identity, exact=True):
                    continue
                candidate['matching'] = True
                accepted.append((candidate, fingerprint))
                checks = [entry for entry, digest in accepted
                          if entry['fit_index'] == fit_index and entry['status'] == 'completed']
                if len({entry['sampling'] for entry in checks}) < 2:
                    continue
                band = Path(directory) / f'{name}-band.png'
                overlay = Path(directory) / f'{name}-border.png'
                save_ring_text_band_preview(native_input, band, color=artifact['color'], ring_guide=guide)
                view = reference.copy()
                cv2.ellipse(view, geometry[0][2], (0, 145, 0), max(2, round(min(view.shape[:2]) / 350)), cv2.LINE_AA)
                if not write_cv(overlay, view):
                    raise ValueError('圆章边框核对图保存失败')
                recovery.update(band_url=url(band), border_url=url(overlay))
                result = _adopt(artifact, candidate, checks, identity)
                return result
            except Exception as exc:
                candidate.update(status='failed', matching=False, error=type(exc).__name__)
                input_record.update(status='failed', error=type(exc).__name__)
    recovery.update(reason='no_consistent_complete_reading',
                    message='校准候选尚未一致读全公司名称，保留原展开结果')
    return []
