"""Sample execution choices must constrain real provider execution and recovery."""
from copy import deepcopy
from datetime import datetime, timedelta
import hashlib
import json
from types import SimpleNamespace

import pytest
from PIL import Image

from receipt_ocr.application.deferred_document import empty_snapshot
from receipt_ocr.application.plans import run_configured
from receipt_ocr.domain.ocr import TextObservation
from receipt_ocr.persistence.database import DEFAULT_RECOGNITION_SETTINGS
from sample_support import SampleCenter
from test_sample_center import samples
from test_sample_library import upload
from test_danzhengtong_jobs import COMMIT, FakeClient


@pytest.fixture(autouse=True)
def footer_reader(monkeypatch):
    reader = SimpleNamespace(recognize=lambda *args, **kwargs: [
        TextObservation('要求到货：2025-10-27', .99, .04, .27, .40, .03),
        TextObservation('签章要求：', .99, .04, .50, .28, .03),
    ])
    monkeypatch.setattr('receipt_ocr.providers.catalog.default_backend', lambda: 'paddle_v6')
    monkeypatch.setattr('receipt_ocr.providers.text.default_text_recognizer', lambda: reader)
    return reader


@pytest.mark.parametrize('mode,providers', [
    ('local', {'paddle_v6'}), ('qingtong', {'qingtong'}),
    ('danzhengtong', {'danzhengtong'}), ('all', {'paddle_v6', 'qingtong', 'danzhengtong'}),
    ('danzhengtong_page', {'danzhengtong'}), ('danzhengtong_seal', {'danzhengtong'}),
    ('both', {'paddle_v6', 'danzhengtong'}),
])
def test_explicit_modes_snapshot_only_selected_providers_and_remote_queue(samples, mode, providers):
    ctx, client = samples
    ctx.analyzer.seal_api.enabled = True
    settings = deepcopy(DEFAULT_RECOGNITION_SETTINGS)
    settings['recognition_config']['seal'] += ['qingtong', 'danzhengtong']
    ctx.database.set_json_setting('recognition_defaults', settings)
    response = client.post('/api/samples/run', json={'filenames': ['one.png', 'two.png'], 'mode': mode})
    assert response.status_code == 202
    service = SampleCenter(ctx)
    with service.database.connect() as con:
        queued = con.execute('SELECT payload_json FROM recognition_jobs').fetchall()
        assert con.execute('SELECT COUNT(*) FROM danzhengtong_jobs').fetchone()[0] == (2 if 'danzhengtong' in providers else 0)
    for row in queued:
        options = json.loads(row['payload_json'])
        plan = options['recognition_config']
        assert {method for stage in ('fields', 'products', 'handwriting', 'date', 'seal') for method in plan[stage]} == providers
        assert 'danzhengtong' not in plan['fields']
        assert options['_sample_execution_mode'] == mode
        assert options['sample_options']['recognition_config'] == plan
    # A changed global or later batch plan must not broaden this saved scope.
    service.database.set_json_setting('recognition_defaults', DEFAULT_RECOGNITION_SETTINGS)
    service.store.recover()
    claimed = service.store.claim()
    assert json.loads(claimed['payload_json'])['_sample_execution_mode'] == mode
    assert json.loads(claimed['payload_json'])['recognition_config'] == json.loads(queued[0]['payload_json'])['recognition_config']
    assert all(item['execution_mode'] == mode for item in client.get('/api/samples').json['items'] if item['job_id'])
    assert all(row['execution_mode'] == mode for row in client.get('/api/samples/history').json)
    assert ctx.database.get_json_setting('recognition_defaults') == settings
    assert ctx.database.list_results() == []


@pytest.mark.parametrize('mode', ['local', 'both'])
def test_local_can_run_with_unconfigured_qingtong_in_saved_plan(samples, mode):
    ctx, client = samples
    settings = deepcopy(DEFAULT_RECOGNITION_SETTINGS)
    settings['recognition_config']['seal'] = ['paddle_v6', 'qingtong', 'danzhengtong']
    ctx.database.set_json_setting('recognition_defaults', settings)
    calls = []
    original = ctx._configured_analyze

    def analyze(*args, **options):
        calls.append(options['recognition_config'])
        return original(*args, **options)

    ctx._configured_analyze = analyze
    assert client.post('/api/samples/run', json={'filenames': ['one.png'], 'mode': mode}).status_code == 202
    service = SampleCenter(ctx)
    job = service.store.claim()
    result, preview = service.worker.execute(job)
    service.store.finish(job, result, preview)
    assert len(calls) == 1
    assert calls[0]['seal'] == ['paddle_v6']
    with service.database.connect() as con:
        assert con.execute('SELECT COUNT(*) FROM danzhengtong_jobs').fetchone()[0] == int(mode == 'both')
    assert client.get('/api/samples').json['items'][0]['status'] == ('测试中' if mode == 'both' else '已完成')


def test_qingtong_executes_only_seal_stage_with_existing_sample_fields(samples):
    ctx, client = samples
    ctx.analyzer.seal_api.enabled = True
    calls = []

    def run_stage(context, stage, request):
        calls.append((stage, request.seal_mode, dict(request.fields)))
        return {'fields': dict(request.fields), 'seal_check': {
            'status': '匹配', 'reliable': True, 'recognized': '甲公司公章'}}

    analyzer = SimpleNamespace(seal_api=SimpleNamespace(enabled=True), run_stage=run_stage)
    def analyze(source, preview, **kwargs):
        return run_configured(analyzer, source, preview,
                              config=kwargs.pop('recognition_config'), **kwargs)

    ctx._configured_analyze = analyze
    assert client.post('/api/samples/run', json={'filenames': ['one.png'], 'mode': 'qingtong'}).status_code == 202
    service = SampleCenter(ctx)
    job = service.store.claim()
    result, preview = service.worker.execute(job)
    service.store.finish(job, result, preview)
    assert calls == [('seal', 'qingtong_only', {'客户名称': '甲公司', '承运商': '承运乙'})]
    assert result['recognition_status']['seal'] == '已执行'
    assert all(result['recognition_status'][stage] == '未执行' for stage in ('fields', 'date', 'handwriting', 'products'))
    assert not service.worker.remote.step()


@pytest.mark.parametrize('standard_color', ['red', 'blue', None])
def test_remote_page_uses_shared_standard_color_from_sample_requirement(samples, standard_color):
    ctx, client = samples
    service = SampleCenter(ctx)
    requirement = '甲公司收货专用章（1）'
    with service.database.connect() as con:
        con.execute('INSERT INTO sample_library(filename,entry_json) VALUES(?,?)',
                    ('one.png', json.dumps({'requirement_group': requirement})))
    if standard_color:
        ctx.database.save_seal_standard({
            'requirement': '甲公司收货专用章(1)', 'recognized': requirement, 'image_name': 'seal.png',
            'shape': 'round', 'color': standard_color, 'source_result_id': 1,
            'source_filename': 'example.png', 'candidate_id': 'seal-1',
        }, expected_revision=0)

    original = Image.new('RGB', (60, 90), 'white')
    original.paste((241, 10, 45), (5, 52, 25, 70))
    original.paste((40, 80, 210), (30, 52, 50, 70))
    original.putpixel((54, 85), (18, 18, 18))  # Handwriting below the form table.
    original.save(ctx.DATA_DIR / 'one.png')
    assert client.post('/api/samples/run', json={'filenames': ['one.png'], 'mode': 'danzhengtong_page'}).status_code == 202
    provider = FakeClient()
    service.worker.remote.client_factory = lambda task: provider
    assert service.worker.remote.step()
    assert provider.uploads == 1 and provider.submits == 1
    assert provider.upload_name == 'one-signing-area.png'
    with Image.open(provider.upload_input) as cleaned:
        assert cleaned.size == (60, 46)
        assert cleaned.convert('RGB').getpixel((10, 16)) == (255, 255, 255)
        expected_blue = (40, 80, 210) if standard_color == 'red' else (255, 255, 255)
        assert cleaned.convert('RGB').getpixel((35, 16)) == expected_blue
        assert cleaned.convert('RGB').getpixel((54, 41)) == (18, 18, 18)


def test_crop_without_a_footer_never_uploads_the_whole_source(samples, footer_reader):
    ctx, client = samples
    footer_reader.recognize = lambda *args, **kwargs: []
    assert client.post('/api/samples/run', json={'filenames': ['one.png'], 'mode': 'danzhengtong_page'}).status_code == 202
    service = SampleCenter(ctx)
    provider = FakeClient()
    service.worker.remote.client_factory = lambda task: provider
    assert service.worker.remote.step()
    assert service.worker.remote.step()
    item = next(row for row in client.get('/api/samples').json['items'] if row['filename'] == 'one.png')
    assert item['status'] == '运行失败'
    assert '未能定位签章要求或签收表格' in json.dumps(item, ensure_ascii=False)
    assert provider.uploads == provider.submits == 0


def test_remote_only_uses_imported_original_and_finishes_while_regular_queue_paused(samples):
    ctx, client = samples
    assert upload(client, 'new.png').status_code == 201
    ctx._configured_analyze = lambda *args, **kwargs: pytest.fail('remote-only must not run local recognition')
    assert client.post('/api/samples/run', json={'filenames': ['new.png'], 'mode': 'danzhengtong'}).status_code == 202
    service = SampleCenter(ctx)
    service.store.set_paused(True)
    provider = FakeClient()
    seen = []
    original = provider.upload_file

    def uploaded(source, **kwargs):
        seen.append(source)
        assert source.is_file() and source.parent.parent == service.artifact_dir
        assert source.name.startswith('signing-area-')
        return original(source, **kwargs)

    provider.upload_file = uploaded
    service.worker.remote.client_factory = lambda task: provider
    assert service.worker.remote.step()
    item = next(row for row in client.get('/api/samples').json['items'] if row['filename'] == 'new.png')
    assert item['danzhengtong']['req_uuid'] == 'original-request'
    assert item['execution_mode'] == 'danzhengtong'
    # Reopening the runtime preserves both mode and the accepted remote request.
    reopened = SampleCenter(ctx)
    reopened.worker.remote.client_factory = lambda task: provider
    provider.ready = True
    reopened.store.remote_action([item['job_id']], 'query')
    for _ in range(8):
        if reopened.store.remote_detail(item['job_id'])['status'] == 'applied':
            break
        assert reopened.worker.remote.step()
    else:
        pytest.fail('the accepted remote-only sample did not finish')
    item = next(row for row in client.get('/api/samples').json['items'] if row['filename'] == 'new.png')
    assert item['status'] == '已完成' and item['danzhengtong']['status'] == 'applied'
    assert len(seen) == provider.uploads == provider.submits == 1
    assert ctx.database.list_results() == []


def test_pending_remote_sample_is_not_submitted_again_by_another_execution_choice(samples):
    ctx, client = samples
    first = client.post('/api/samples/run', json={'filenames': ['one.png'], 'mode': 'danzhengtong'})
    assert first.status_code == 202
    service = SampleCenter(ctx)
    provider = FakeClient()
    service.worker.remote.client_factory = lambda task: provider
    assert service.worker.remote.step()
    response = client.post('/api/samples/run', json={'filenames': ['one.png'], 'mode': 'local'})
    assert response.json['accepted'] == [] and response.json['skipped'] == ['one.png']
    assert len(client.get('/api/samples/history').json) == 1
    assert provider.uploads == provider.submits == 1


@pytest.mark.parametrize('mode', ['', 'other', [], True, 3])
def test_invalid_mode_creates_no_jobs(samples, mode):
    _, client = samples
    assert client.post('/api/samples/run', json={'filenames': ['one.png'], 'mode': mode}).status_code == 400
    assert client.get('/api/samples/history').json == []


@pytest.mark.parametrize('mode', ['qingtong', 'all'])
def test_qingtong_requires_configuration_before_any_job_is_created(samples, mode):
    _, client = samples
    response = client.post('/api/samples/run', json={'filenames': ['one.png'], 'mode': mode})
    assert response.status_code == 400
    assert '清瞳' in response.json['error']
    assert client.get('/api/samples/history').json == []


@pytest.fixture
def sample_remote_calls(samples, monkeypatch):
    context, client = samples
    center = SampleCenter(context)
    monkeypatch.setattr(context, '_configured_analyze', lambda *args, **kwargs: pytest.fail('local recognition ran'))
    page = FakeClient()
    page.ready = True
    submits, queries = [], []
    unavailable = set()

    def prepare(source, artifact_dir, prefix):
        artifact_dir.mkdir(exist_ok=True)
        crops = []
        for index in range(2):
            path = artifact_dir / f'stamp-{index}.png'
            Image.new('RGB', (32, 24), 'red').save(path)
            crops.append({'index': index, 'input_path': str(path),
                          'input_sha256': hashlib.sha256(path.read_bytes()).hexdigest(),
                          'region': {'x': 0.1 + index * 0.4, 'y': 0.8, 'width': 0.2, 'height': 0.1,
                                     'role': '收货客户章'}})
        return crops

    class StampClient(FakeClient):
        def upload_file(self, source, *, file_name=None):
            return super().upload_file(source, file_name=file_name or source.name)

        def submit(self, filename, file_id):
            submits.append(filename)
            return {'data': {'reqUuid': f'{filename}-{len(submits)}'}}

        def get_result(self, req_uuid, **kwargs):
            queries.append(req_uuid)
            commit = None if req_uuid in unavailable else {
                name: COMMIT[name] for name in ('收货客户印章',)}
            return {'data': {'commitResult': commit}}

    seal = StampClient()
    center.worker.remote.client_factory = lambda task: seal if task.get('_seal_request') else page
    monkeypatch.setattr('receipt_ocr.danzhengtong_seal.prepare_requests', prepare)

    def listed():
        return next(row for row in client.get('/api/samples').json['items'] if row['filename'] == 'one.png')

    def finish():
        for _ in range(20):
            item = listed()
            if item['status'] != '测试中':
                return item
            if item['danzhengtong']['status'] == 'waiting':
                center.store.remote_action([item['job_id']], 'query')
            assert center.worker.remote.step()
        pytest.fail('sample did not finish')

    return SimpleNamespace(center=center, client=client, page=page, submits=submits, queries=queries,
                           unavailable=unavailable, listed=listed, finish=finish)


def test_selective_runs_only_call_the_selected_model_and_keep_the_other_result(sample_remote_calls):
    runtime = sample_remote_calls
    previous = None
    for mode in ('danzhengtong_page', 'danzhengtong_seal', 'danzhengtong_page'):
        assert runtime.client.post('/api/samples/run', json={'filenames': ['one.png'], 'mode': mode}).status_code == 202
        item = runtime.finish()
        assert item['status'] == '已完成'
        result = runtime.center.database.get_result(item['result_id'])
        assert result['date_check']['actual'] == '2025-10-27'
        assert result['fields'].get('客户名称') != '测试客户'
        truth = runtime.client.get(f"/api/samples/results/{item['result_id']}/ground-truth").json
        assert truth['entry']['actual_date'] == '2025-10-27'
        assert truth['entry']['date_present'] is True
        assert truth['entry']['date_annotation_source'] == 'danzhengtong'
        assert [row['action'] for row in truth['history']] == ['单证通自动标注签收日期']
        if previous is None:
            assert runtime.page.submits == 1 and not runtime.submits
        else:
            assert result['seal_check']['recognized'] == '测试客户专用章'
            assert len(runtime.submits) == 2
            assert any(variant['method'] == 'danzhengtong' for variant in result['recognition_variants']['seal'])
        previous = result
    assert runtime.page.submits == 2
    statistics = lambda: next(row for row in runtime.client.get('/api/samples/statistics').json['items']
                              if row['filename'] == 'one.png')
    assert statistics()['expected_date'] is None
    saved = runtime.client.patch(f"/api/samples/results/{item['result_id']}/annotations", json={
        'revision': truth['revision'], 'date_present': True, 'actual_date': '2025-10-27'}).json
    assert 'date_annotation_source' not in saved['entry']
    assert statistics()['dates']['danzhengtong']['state'] == '正确'


@pytest.mark.parametrize('annotation,auto_fills', [
    ({'human_note': '已有备注'}, True),
    ({'date_present': False, 'actual_date': ''}, False),
    ({'date_present': True, 'actual_date': '2025-10-28'}, False),
    ({'date_annotation_source': 'manual'}, False),
    ({'fields': {'要求到货': '2025-10-28'}}, False),
])
def test_remote_date_fills_only_unlabeled_samples(sample_remote_calls, annotation, auto_fills):
    runtime = sample_remote_calls
    with runtime.center.database.connect() as con:
        con.execute('INSERT INTO sample_library(filename,entry_json) VALUES(?,?)',
                    ('one.png', json.dumps(annotation, ensure_ascii=False)))
    assert runtime.client.post('/api/samples/run', json={'filenames': ['one.png'], 'mode': 'danzhengtong_page'}).status_code == 202
    item = runtime.finish()
    truth = runtime.client.get(f"/api/samples/results/{item['result_id']}/ground-truth").json
    expected = {**annotation, 'date_present': True, 'actual_date': '2025-10-27',
                'date_annotation_source': 'danzhengtong'} if auto_fills else annotation
    assert truth['entry'] == expected
    assert bool(truth['history']) is auto_fills


def test_only_a_matching_independent_date_creates_a_sample_annotation(sample_remote_calls, monkeypatch):
    runtime = sample_remote_calls
    mismatch = deepcopy(COMMIT)
    mismatch['签收日期']['value'] = '2025-10-28'
    monkeypatch.setattr(runtime.page, 'get_result', lambda *args, **kwargs: {'data': {'commitResult': mismatch}})
    assert runtime.client.post('/api/samples/run', json={'filenames': ['one.png'], 'mode': 'danzhengtong_page'}).status_code == 202
    result_id = runtime.finish()['result_id']
    assert runtime.center.database.get_result(result_id)['recognition_variants']['date'][0]['details']['date_check']['status'] == '不匹配'
    assert 'actual_date' not in runtime.client.get(f'/api/samples/results/{result_id}/ground-truth').json['entry']


def test_date_is_annotated_when_the_remote_result_is_applied_to_an_existing_run(sample_remote_calls):
    runtime = sample_remote_calls
    assert runtime.client.post('/api/samples/run', json={'filenames': ['one.png'], 'mode': 'both'}).status_code == 202
    job = runtime.center.store.claim()
    options = json.loads(job['payload_json'])
    runtime.center.store.finish(job, {'_assembly_snapshot': empty_snapshot(
        options['recognition_config'], options.get('previous_fields'))})
    result_id = runtime.center.store.get(job['id'])['result_id']
    url = f'/api/samples/results/{result_id}/ground-truth'
    assert 'actual_date' not in runtime.client.get(url).json['entry']
    assert runtime.finish()['result_id'] == result_id
    assert runtime.client.get(url).json['entry']['actual_date'] == '2025-10-27'


@pytest.mark.parametrize('old_result_available', [True, False])
def test_partial_sample_retries_only_the_timed_out_stamp(sample_remote_calls, old_result_available):
    runtime = sample_remote_calls
    assert runtime.client.post('/api/samples/run', json={'filenames': ['one.png'], 'mode': 'danzhengtong'}).status_code == 202
    job_id = runtime.listed()['job_id']
    for _ in range(3):
        assert runtime.center.worker.remote.step()
    for _ in range(2):
        runtime.center.store.remote_action([job_id], 'query')
        assert runtime.center.worker.remote.step()
    store = runtime.center.store
    with store.database.connect() as con:
        row = con.execute('SELECT id,seal_requests_json FROM danzhengtong_jobs WHERE job_id=?', (job_id,)).fetchone()
        state = json.loads(row['seal_requests_json'])
        finished, waiting = state['requests']
        assert finished['status'] == 'completed' and waiting['status'] == 'waiting'
        waiting['submitted_at'] = (datetime.now().astimezone() - timedelta(minutes=6)).isoformat()
        con.execute('UPDATE danzhengtong_jobs SET seal_requests_json=? WHERE id=?', (json.dumps(state), row['id']))
    item = runtime.finish()
    assert item['status'] == '部分完成'
    assert item['danzhengtong']['stamps']['timed_out'] == [2]
    assert item['danzhengtong']['stamps']['retryable'] and not item['danzhengtong']['page']['retryable']
    result_id = item['result_id']
    result = runtime.client.get(f'/api/samples/results/{result_id}').json
    assert '单证通印章（第2枚）等待结果超时（5 分钟）' in result['review_reasons']
    previous_uuid = waiting['req_uuid']
    if not old_result_available:
        runtime.unavailable.add(previous_uuid)
    runtime.queries.clear()
    retry_url = f'/api/samples/jobs/{job_id}/danzhengtong/retry'
    payload = {'remote_id': item['danzhengtong']['id'], 'branch': 'seal'}
    assert runtime.client.post(retry_url, json=payload).status_code == 202
    assert runtime.client.post(retry_url, json=payload).status_code == 409
    assert runtime.listed()['status'] == '测试中'
    item = runtime.finish()
    assert item['status'] == '已完成' and item['result_id'] == result_id
    assert runtime.queries[0] == previous_uuid and finished['req_uuid'] not in runtime.queries
    assert runtime.page.submits == runtime.page.queries == 1
    assert runtime.submits == ['stamp-0.png', 'stamp-1.png'] + ([] if old_result_available else ['stamp-1.png'])
    result = runtime.center.database.get_result(result_id)
    assert result['date_check']['actual'] == '2025-10-27'
    assert result['danzhengtong_seal']['requests'][0]['req_uuid'] == finished['req_uuid']
    with store.database.connect() as con:
        assert con.execute('SELECT COUNT(*) FROM danzhengtong_jobs WHERE job_id=?', (job_id,)).fetchone()[0] == 2


def test_page_timeout_rechecks_the_original_page_and_keeps_both_stamp_results(sample_remote_calls):
    runtime = sample_remote_calls
    assert runtime.client.post('/api/samples/run', json={'filenames': ['one.png'], 'mode': 'danzhengtong'}).status_code == 202
    job_id = runtime.listed()['job_id']
    assert runtime.center.worker.remote.step()
    with runtime.center.database.connect() as con:
        submitted_at = (datetime.now().astimezone() - timedelta(minutes=6)).isoformat()
        con.execute('UPDATE danzhengtong_jobs SET submitted_at=? WHERE job_id=?', (submitted_at, job_id))
    item = runtime.finish()
    assert item['status'] == '部分完成'
    assert item['danzhengtong']['page']['timed_out']
    assert item['danzhengtong']['stamps']['completed'] == 2
    assert runtime.page.queries == 0
    retry_url = f'/api/samples/jobs/{job_id}/danzhengtong/retry'
    assert runtime.client.post(retry_url, json={'remote_id': item['danzhengtong']['id'], 'branch': 'page'}).status_code == 202
    assert runtime.finish()['status'] == '已完成'
    assert runtime.page.submits == runtime.page.queries == 1
    assert len(runtime.submits) == len(runtime.queries) == 2
