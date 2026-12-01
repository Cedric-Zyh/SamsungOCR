import json

import pytest

from receipt_ocr.application.deferred_document import empty_snapshot, mark_danzhengtong_pending
from receipt_ocr.jobs.worker import JobCancelled
from sample_support import SampleCenter
from test_sample_center import samples


def test_run_progress_includes_remote_wait_and_is_scoped_to_original_run(samples):
    ctx, client = samples
    response = client.post('/api/samples/run', json={
        'filenames': ['one.png', 'two.png', 'three.png', 'blank.png'], 'mode': 'danzhengtong'})
    task_id = response.json['task_id']
    service = SampleCenter(ctx)
    initial = client.get(f'/api/samples/tasks/{task_id}').json
    assert initial['total'] == initial['submitting'] == 4
    assert initial['processed'] == 0 and not initial['finished']
    with service.database.connect() as con:
        for name, status, remote in [
            ('one.png', 'succeeded', 'waiting'), ('two.png', 'succeeded', 'applied'),
            ('three.png', 'failed', 'failed'), ('blank.png', 'queued', 'received'),
        ]:
            con.execute('UPDATE recognition_jobs SET status=? WHERE filename=?', (status, name))
            con.execute('UPDATE danzhengtong_jobs SET status=? WHERE job_id IN (SELECT id FROM recognition_jobs WHERE filename=?)', (remote, name))
    progress = client.get(f'/api/samples/tasks/{task_id}').json
    assert (progress['completed'], progress['failed'], progress['waiting'], progress['processed']) == (1, 1, 2, 2)
    assert not progress['finished']
    with service.database.connect() as con:
        con.execute("UPDATE recognition_jobs SET status='succeeded'")
        con.execute("UPDATE danzhengtong_jobs SET status='applied'")
    finished = client.get(f'/api/samples/tasks/{task_id}').json
    assert finished['processed'] == finished['total'] == 4 and finished['finished']
    newer = client.post('/api/samples/run', json={'filenames': ['one.png'], 'mode': 'local'}).json
    assert newer['task_id'] != task_id
    assert client.get(f'/api/samples/tasks/{task_id}').json == finished
    latest = client.get(f"/api/samples/tasks/{newer['task_id']}").json
    assert latest['total'] == latest['queued'] == 1 and latest['processed'] == 0


def test_progress_counts_uncertain_submissions_and_cancelled_jobs_as_attention(samples):
    ctx, client = samples
    response = client.post('/api/samples/run', json={'filenames': ['one.png', 'two.png'], 'mode': 'danzhengtong'})
    service = SampleCenter(ctx)
    with service.database.connect() as con:
        con.execute("UPDATE recognition_jobs SET status='succeeded' WHERE filename='one.png'")
        con.execute("UPDATE danzhengtong_jobs SET status='unknown' WHERE job_id IN (SELECT id FROM recognition_jobs WHERE filename='one.png')")
        con.execute("UPDATE recognition_jobs SET status='cancelled' WHERE filename='two.png'")
    progress = client.get(f"/api/samples/tasks/{response.json['task_id']}").json
    assert progress['failed'] == progress['cancelled'] == 1
    assert progress['processed'] == 2 and progress['finished']
    assert client.get('/api/samples/tasks/not-a-task').status_code == 404
    # The cancelled job is still counted by batch progress.
    assert [row['filename'] for row in client.get('/api/samples/history').json] == ['one.png']


def test_stop_run_ends_only_its_unfinished_work_and_keeps_saved_results(samples):
    ctx, client = samples
    service = SampleCenter(ctx)
    saved = client.post('/api/samples/run', json={'filenames': ['three.png'], 'mode': 'local'})
    assert saved.status_code == 202
    previous = service.store.claim()
    assert service.store.finish(previous, {'overall': '通过', 'fields': {}})
    previous_result_id = service.store.get(previous['id'])['result_id']
    assert client.post(f"/api/samples/tasks/{saved.json['task_id']}/stop").json['completed'] == 1

    response = client.post('/api/samples/run', json={
        'filenames': ['one.png', 'two.png', 'three.png'], 'mode': 'both'})
    assert response.status_code == 202
    task_id = response.json['task_id']
    finished = service.store.claim()
    plan = json.loads(finished['payload_json'])['recognition_config']
    result = mark_danzhengtong_pending({'overall': '需人工复核', 'fields': {}}, plan)
    result['_assembly_snapshot'] = empty_snapshot(plan)
    assert service.store.finish(finished, result)
    running = service.store.claim()
    remote = service.store.claim_remote()
    assert service.store.get(remote['job_id'])['task_id'] == task_id
    other = client.post('/api/samples/run', json={'filenames': ['blank.png'], 'mode': 'danzhengtong_page'})
    assert other.status_code == 202

    stopped = client.post(f'/api/samples/tasks/{task_id}/stop')
    assert stopped.status_code == 200
    assert stopped.json['finished'] and stopped.json['cancelled'] == stopped.json['total'] == 3
    assert client.post(f'/api/samples/tasks/{task_id}/stop').json == stopped.json
    assert client.get(f'/api/samples/tasks/{task_id}').json == stopped.json
    assert client.post('/api/samples/tasks/not-a-task/stop').status_code == 404
    assert client.get(f"/api/samples/tasks/{other.json['task_id']}").json['submitting'] == 1
    assert not service.store.update_remote(remote, status='waiting')
    assert not service.store.finish(running, {'overall': '通过', 'fields': {}})
    with pytest.raises(JobCancelled):
        service.store.update_progress(running, {})

    listing = {row['filename']: row for row in client.get('/api/samples').json['items']}
    assert listing['one.png']['status'] == '部分完成'
    assert listing['one.png']['result_id'] == service.store.get(finished['id'])['result_id']
    assert not listing['one.png']['danzhengtong']['queryable']
    detail = client.get(f"/api/samples/results/{listing['one.png']['result_id']}").json
    assert detail['recognition_status']['date'] == '单证通识别已结束'
    assert not any(variant.get('pending') for variant in detail['recognition_variants']['date'])
    assert listing['three.png']['result_id'] == previous_result_id
    assert listing['two.png']['status'] == '未测试'
    assert client.get('/api/samples/image/two.png').status_code == 200
    rerun = client.post('/api/samples/run', json={'filenames': ['two.png'], 'mode': 'local'})
    assert rerun.json['accepted'] == ['two.png']
