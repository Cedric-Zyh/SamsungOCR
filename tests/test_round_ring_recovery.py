from copy import deepcopy
from pathlib import Path
from shutil import copyfile
from types import SimpleNamespace

import cv2
import numpy as np
import pytest

from receipt_ocr.domain.ocr import TextObservation
from receipt_ocr.domain.parsing.parsing_seals import compare_seal_text_strict
from receipt_ocr.domain.seal_standards import seal_candidates
from receipt_ocr.imaging.crops import _enlarge_seal
from receipt_ocr.imaging.round_recovery import round_border_candidates, round_recovery_maps
from receipt_ocr.recognition.seal import pipeline
from receipt_ocr.recognition.seal.preprocess import round_recovery as recovery
from receipt_ocr.runtime.scope import provider_scope
from receipt_ocr.stages.seal import _round_stamp_candidates

NAME = '深圳测试有限公司福州仓库'
WRONG = '深圳测式有限公司福州仓库'
REQUIREMENT = NAME + '收货专用章（1）'
PREFIX = '/files/artifacts/test/seals'


def stamp(color='red', pale=False):
    image = np.full((500, 500, 3), 255, np.uint8)
    ink = ((225, 225, 255) if pale else (20, 20, 235)) if color == 'red' else (235, 20, 20)
    cv2.circle(image, (250, 250), 205, ink, 7)
    for theta in np.linspace(.2, 5.9, 18):
        center = (round(250 + 153 * np.cos(theta)), round(250 + 153 * np.sin(theta)))
        cv2.line(image, center, (center[0] + 7, center[1] + 21), ink, 4)
    cv2.rectangle(image, (200, 220), (300, 280), ink, -1)
    return image


@pytest.fixture
def case(tmp_path, monkeypatch):
    monkeypatch.setenv('SEAL_ROUND_RING_RECOVERY', 'auto')
    raw = stamp()
    current = _enlarge_seal(raw)
    coverage = np.zeros(current.shape[:2], np.uint8)
    coverage[430:570, 390:610] = 255
    masked = current.copy()
    masked[coverage > 0] = 255
    for name, image in [('original', raw), ('enhanced', current), ('ring-input', masked),
                        ('type-mask', coverage), ('ring', np.full((100, 1000), 255, np.uint8))]:
        assert cv2.imwrite(str(tmp_path / f'seal-0-{name}.png'), image)
    url = lambda name: f'{PREFIX}/seal-0-{name}.png'
    artifact = dict(index=0, region_id='seal-0', shape='圆形', shape_code='round', color='red',
                    original_url=url('original'), ring_input_url=url('ring-input'),
                    ring_input_source_url=url('enhanced'), ring_input_mask_url=url('type-mask'),
                    ring_input_box=[390, 430, 610, 570], unwrapped_url=url('ring'),
                    unwrapped_text=WRONG, unwrapped_raw_text=WRONG, unwrap_texts=[WRONG],
                    round_type_band_text='收货专用章(1)', ring_reorder={'text': WRONG}, errors=[],
                    inputs=[dict(id='seal-0:ring', channel='ring', image_url=url('ring'), status='completed')],
                    reads=[dict(id='seal-0:ring:0', input_id='seal-0:ring', region_id='seal-0',
                                channel='ring', text=WRONG, confidence=.99, provider='paddle_v6',
                                image_url=url('ring'))])
    return artifact, tmp_path


def reader(text=NAME, confidence=.99):
    calls = []
    def read(path, **kwargs):
        calls.append(Path(path))
        return [TextObservation(text, confidence, 0, 0, 1, 1)]
    return SimpleNamespace(read_line=read, calls=calls)


def run(case, engine=None, **kwargs):
    artifact, directory = case
    return recovery.read_round_recovery(artifact, directory, 0, PREFIX, reader=engine or reader(),
                                       provider=kwargs.pop('provider', 'paddle_v6'),
                                       requirement=kwargs.pop('requirement', REQUIREMENT), **kwargs)


def test_round_geometry_uses_relative_strength_and_rejects_rectangle_and_missing_rim():
    for image in (stamp(), stamp(pale=True), stamp('blue')):
        color = 'blue' if image[250, 250, 0] > image[250, 250, 2] else 'red'
        candidates = round_border_candidates(image, color)
        assert candidates and len(candidates[0]['thresholds']) >= 2
        assert candidates[0]['support']['coverage'] >= .85
        center = candidates[0]['geometry'][0][2][0]
        assert np.linalg.norm(np.subtract(center, (250, 250))) < 4
    image = np.full((500, 500, 3), 255, np.uint8)
    cv2.rectangle(image, (50, 50), (450, 450), (20, 20, 235), 6)
    assert round_border_candidates(image, 'red') == []
    assert round_border_candidates(np.full_like(image, 255), 'red') == []


def test_complete_name_including_branch_keeps_original_evidence_without_extra_reads(case, monkeypatch):
    artifact, directory = case
    artifact['unwrapped_text'] = NAME
    before = deepcopy(artifact)
    monkeypatch.setattr(recovery, 'round_border_candidates', lambda *a: pytest.fail('already complete'))
    engine = reader()
    assert run(case, engine) == []
    assert engine.calls == [] and artifact == before
    assert not list(directory.glob('*round-recovery*'))


@pytest.mark.parametrize('change', [
    {'shape_code': 'ellipse'}, {'shape_code': 'rectangle'}, {'role': '发货单位章'},
    {'region_id': 'seal-1'}, {'index': 1}, {'pending': True},
    {'provider': 'danzhengtong'}, {'multi_zone_layout': {'method': 'custom'}},
    {'round_type_band_text': '商品付讫章'}, {'double_border_layout': {'method': 'custom'}},
    {'receiving_form': {'managed': True}}, {'receiving_number': {'status': 'conflict'}},
])
def test_other_styles_regions_and_inactive_evidence_do_not_enter_recovery(case, change):
    artifact, directory = case
    artifact.update(change)
    before = deepcopy(artifact)
    engine = reader()
    assert run(case, engine) == []
    assert artifact == before and engine.calls == []
    assert not list(directory.glob('*round-recovery*'))


def test_feature_switch_and_provider_scope_prevent_any_extra_read(case, monkeypatch):
    artifact, directory = case
    before = deepcopy(artifact)
    engine = reader()
    monkeypatch.setenv('SEAL_ROUND_RING_RECOVERY', 'off')
    assert run(case, engine) == []
    monkeypatch.setenv('SEAL_ROUND_RING_RECOVERY', 'auto')
    with provider_scope({'qingtong'}):
        assert run(case, engine) == []
    assert run(case, engine, provider='qingtong') == []
    assert artifact == before and engine.calls == []


def test_name_parsing_preserves_warehouse_and_does_not_guess_codes_or_alternatives():
    assert recovery.ring_identity(REQUIREMENT) == NAME
    assert recovery.ring_identity('湖南承远三星电子服务中心') == '湖南承远三星电子服务中心'
    assert recovery.ring_identity('北京永乐DC010DCM收货专用章②') == ''
    assert recovery.ring_identity('甲有限公司或乙有限公司收货专用章') == ''


def test_native_input_preserves_exact_center_mask_and_source_pixels(case):
    artifact, directory = case
    source = directory / 'seal-0-original.png'
    before = source.read_bytes()
    _, _, gray, intact, correlation = recovery._native_pixels(artifact, directory, 0, PREFIX)
    assert (gray[450:550, 420:580] == 255).all()
    assert (intact[450:550, 420:580] < 255).any()
    assert correlation > .8 and source.read_bytes() == before


def test_temporary_run_resolves_only_its_registered_mask_without_a_public_url(case):
    artifact, directory = case
    artifact.update(original_url='', ring_input_url='', ring_input_source_url='', ring_input_mask_url='',
                    ring_input_name='seal-0-ring-input.png', ring_input_source_name='seal-0-enhanced.png')
    artifact['inputs'].append({'id': 'seal-0:type-mask', 'name': 'type-mask', 'image_url': ''})
    _, _, gray, intact, _ = recovery._native_pixels(artifact, directory, 0, '')
    assert (gray[450:550, 420:580] == 255).all()
    assert (intact[450:550, 420:580] < 255).any()
    artifact['inputs'][-1]['id'] = 'seal-1:type-mask'
    assert recovery._native_pixels(artifact, directory, 0, '') is None


@pytest.mark.parametrize('reason', ['mask_missing', 'wrong_frame', 'unknown_rotation', 'other_region_image'])
def test_inconsistent_pixel_frames_or_source_links_preserve_primary(case, reason):
    artifact, directory = case
    if reason == 'mask_missing':
        (directory / 'seal-0-type-mask.png').unlink()
    elif reason == 'wrong_frame':
        cv2.imwrite(str(directory / 'seal-0-ring-input.png'), np.full((800, 800, 3), 255, np.uint8))
    elif reason == 'unknown_rotation':
        artifact['orientation'] = {'applied_rotation': 90}
    else:
        artifact['original_url'] = f'{PREFIX}/seal-1-original.png'
    before = deepcopy(artifact)
    engine = reader()
    assert run(case, engine) == []
    assert artifact == before and engine.calls == []


def test_distinct_actual_views_can_replace_only_the_ring_and_keep_raw_history(case):
    artifact, directory = case
    before = deepcopy(artifact)
    originals = {p.name: p.read_bytes() for p in directory.iterdir()}
    engine = reader()
    assert run(case, engine) == [NAME]
    evidence = artifact['round_ring_recovery']
    assert evidence['status'] == 'adopted'
    assert 2 <= len(engine.calls) <= 6
    assert len(evidence['agreeing_ids']) >= 2
    assert artifact['unwrapped_text'] == NAME
    assert artifact['unwrapped_url'] == evidence['selected_image_url']
    assert artifact['ring_input_url'] == evidence['input_url']
    assert artifact['round_type_band_text'] == before['round_type_band_text']
    assert evidence['primary']['unwrapped_text'] == WRONG
    assert evidence['primary']['unwrapped_url'] == before['unwrapped_url']
    assert artifact['reads'][0]['text'] == WRONG
    assert artifact['reads'][0]['matching'] is False
    active = [r for r in artifact['reads'] if r.get('matching') is not False]
    assert len(active) == 1 and active[0]['region_id'] == 'seal-0'
    assert all((directory / name).read_bytes() == contents for name, contents in originals.items())
    texts = _round_stamp_candidates([NAME], [artifact])
    assert compare_seal_text_strict(REQUIREMENT, texts)['status'] == '匹配'
    candidates = seal_candidates({'fields': {'签章要求': REQUIREMENT},
                                  'processing_artifacts': {'seals': [artifact]}})
    assert candidates[0]['text_status'] == '匹配'


@pytest.mark.parametrize('text,confidence', [(WRONG, .999), (NAME, .89), (NAME, float('nan')),
                                            (NAME[:-1], .999), (NAME.replace('福州', '泉州'), .999)])
def test_wrong_partial_or_weak_names_never_get_promoted(case, text, confidence):
    artifact, _ = case
    engine = reader(text, confidence)
    assert run(case, engine) == []
    assert artifact['unwrapped_text'] == WRONG
    assert artifact['reads'][0].get('matching') is not False
    assert artifact['round_ring_recovery']['status'] == 'not_adopted'
    assert len(engine.calls) <= 6


def test_identical_image_duplicates_cannot_supply_two_confirmations(case, monkeypatch):
    original = round_recovery_maps
    monkeypatch.setattr(recovery, 'round_recovery_maps', lambda geometry, mode: original(geometry, 'radial'))
    artifact, _ = case
    engine = reader()
    assert run(case, engine) == []
    assert len(engine.calls) == 1
    assert artifact['round_ring_recovery']['status'] == 'not_adopted'
    assert any(c['status'] == 'duplicate' for c in artifact['round_ring_recovery']['candidates'])


def test_failed_auxiliary_image_write_cannot_partially_retire_original_ring(case, monkeypatch):
    real_write = recovery.write_cv
    monkeypatch.setattr(recovery, 'write_cv', lambda path, image:
                        False if str(path).endswith('-border.png') else real_write(path, image))
    artifact, _ = case
    assert run(case) == []
    assert artifact['unwrapped_text'] == WRONG
    assert artifact['reads'][0]['channel'] == 'ring'
    assert artifact['round_ring_recovery']['status'] == 'not_adopted'


def test_company_recovery_does_not_accept_a_wrong_or_missing_center_number(case):
    artifact, _ = case
    artifact['round_type_band_text'] = '收货专用章(2)'
    assert run(case) == [NAME]
    assert compare_seal_text_strict(REQUIREMENT, _round_stamp_candidates([NAME], [artifact]))['status'] != '匹配'


@pytest.mark.parametrize('blocker', [None, 'form', 'number'])
def test_pipeline_uses_new_ring_only_after_form_and_number_checks(case, monkeypatch, blocker):
    artifact, directory = case
    working = directory / 'seals'
    working.mkdir()
    for path in directory.iterdir():
        if path.is_file():
            copyfile(path, working / path.name)
    artifact['reads'] = []
    entry = artifact['inputs'][0]
    monkeypatch.setattr(pipeline, 'prepare_inputs', lambda *a: (deepcopy(artifact), [(entry, working / 'seal-0-ring.png')]))
    class Reader:
        def read_line(self, path, **kwargs):
            return [TextObservation(WRONG if Path(path).name == 'seal-0-ring.png' else NAME, .99, 0, 0, 1, 1)]
    monkeypatch.setattr(pipeline, 'OcrReader', Reader)
    monkeypatch.setattr(pipeline, 'read_ring_serial', lambda *a, **k: None)
    steps = []
    def receiving_form(item, *args, **kwargs):
        steps.append('form')
        if blocker == 'form':
            item['receiving_form'] = {'managed': True, 'status': 'adopted'}
            return ['表格章已核验的独立身份']
    def receiving_number(item, *args, **kwargs):
        steps.append('number')
        if blocker == 'number':
            item['receiving_number'] = {'status': 'conflict'}
    def after_checks(*args, **kwargs):
        assert steps == ['form', 'number']
        return recovery.read_round_recovery(*args, **kwargs)
    monkeypatch.setattr(pipeline, 'recognize_receiving_form', receiving_form)
    monkeypatch.setattr(pipeline, 'read_receiving_number', receiving_number)
    monkeypatch.setattr(pipeline, 'read_round_recovery', after_checks)
    texts, artifacts = pipeline._recognize_local_seals(
        directory / 'unused-page.png', [], [SimpleNamespace(role='客户章')], directory,
        '/files/artifacts/test', 'paddle_v6', requirement=REQUIREMENT)
    # The normal pipeline owns an artifact_dir/seals folder.
    if blocker is None:
        assert artifacts[0]['round_ring_recovery']['status'] == 'adopted'
        assert NAME in texts and WRONG not in texts
    else:
        assert not artifacts[0].get('round_ring_recovery')
        assert texts == (['表格章已核验的独立身份'] if blocker == 'form' else [])
        assert not list(working.glob('*round-recovery*'))
