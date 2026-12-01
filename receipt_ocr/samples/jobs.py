"""Sample queue policies and atomic batch publication."""
import hashlib
import json
import uuid

from receipt_ocr.application.danzhengtong_input import uses_signing_area
from receipt_ocr.domain.remote_runs import LocalAttempt, RemoteRunLink
from receipt_ocr.domain.remote_tasks import aggregate_remote, recheck_expired_request, remote_state, reset_seal_request
from receipt_ocr.jobs.service import ReceiptJobService
from receipt_ocr.jobs.store import JobStore
from receipt_ocr.jobs.activity import active_job_filenames
from receipt_ocr.jobs.worker import JobCancelled
from receipt_ocr.persistence.database_clock import now_iso
from receipt_ocr.persistence.result_versions import result_revision
from .library import LibraryConflict
from .execution import DANZHENGTONG_ONLY, REGULAR_ONLY
from .progress import read_run_progress
from .result_filters import sample_job_rows_sql


class SampleJobService(ReceiptJobService):
    def __init__(self, *args, library, **kwargs):
        super().__init__(*args, **kwargs)
        self.library = library

    def source_for(self, job):
        return self.library.source(job['filename'])


class SampleJobStore(JobStore):
    def __init__(self, database, library, *, standards_database=None):
        super().__init__(database, standards_database=standards_database)
        self.library = library

    def page_seal_requirement(self, job, source_hash):
        from .requirement_groups import group_name

        with self.database.connect() as con:
            entry = self.library.entry(job['filename'], connection=con) or {}
        requirement = ((entry.get('fields') or {}).get('签章要求') or group_name(entry)
                       or super().page_seal_requirement(job, source_hash))
        if requirement:
            return requirement
        with self.database.connect() as con:
            row = con.execute("""SELECT json_extract(r.result_json, '$.fields.签章要求') AS requirement
                FROM recognition_jobs j JOIN results r ON r.id=j.result_id AND r.deleted_at=''
                WHERE j.filename=? AND j.id<>? AND j.status='succeeded'
                  AND json_extract(j.branch_snapshot_json, '$.snapshot.source_hash')=?
                  AND requirement<>''
                ORDER BY j.rowid DESC LIMIT 1""", (job['filename'], job['id'], source_hash)).fetchone()
        return row['requirement'] if row else ''

    def _prepare_result(self, con, job, result):
        from receipt_ocr.samples.renaming import rename_recognized_sample
        return rename_recognized_sample(self.library, con, job, result)

    def _merge_result(self, con, job, result, snapshot, *, error):
        from .preservation import merge_regular_sample_result
        return merge_regular_sample_result(self, con, job, result, snapshot, error=error)

    def _recognition_saved(self, con, job, result_id, result, *, remote=None):
        from .annotations import SampleAnnotations

        if json.loads(job['payload_json']).get('_sample_execution_mode') in REGULAR_ONLY:
            return
        if remote is not None:
            plan = json.loads(remote['plan_json'])
            state = remote_state(dict(remote))
            if ('danzhengtong' not in plan.get('date', [])
                    or state.get('sample_branch_retry') == 'seal'
                    or state['page']['status'] != 'completed'):
                return
        SampleAnnotations(self.library).annotate_matched_date(con, job['filename'], result_id, result)

    def resolve_claim_options(self, saved_options, current_settings):
        # A sample comparison keeps the exact plan selected when it was queued.
        options = super().resolve_claim_options(saved_options, current_settings)
        return {**options, **(saved_options.get("sample_options") or {})}

    def update_progress(self, claimed, event):
        if not super().update_progress(claimed, event):
            raise JobCancelled

    def stop_run(self, task_id):
        """Stop the unfinished work in this batch and retain committed results."""
        message, timestamp = '本次运行已结束', now_iso()
        with self.database.connect() as con:
            con.execute('BEGIN IMMEDIATE')
            jobs = con.execute("""UPDATE recognition_jobs
                SET status='cancelled',finished_at=?,error_message=?
                WHERE task_id=? AND status IN ('awaiting_upload','queued','running')
                RETURNING id,filename,attempt,result_id""", (timestamp, message, task_id)).fetchall()
            remote_jobs = con.execute("""UPDATE danzhengtong_jobs
                SET status='cancelled',error_message=?,updated_at=?,lease_until='',next_query_at='',manual_query=0
                WHERE active=1 AND status IN ('queued','submitting','waiting','received')
                  AND job_id IN (SELECT id FROM recognition_jobs WHERE task_id=?)
                RETURNING job_id, (req_uuid<>'' OR recognition_call_json<>'{}'
                    OR json_array_length(seal_requests_json,'$.requests')>0) AS has_trace""",
                (message, timestamp, task_id)).fetchall()
            for job in jobs:
                if job['attempt']:
                    self.database.save_recognition_calls(job['filename'], None,
                        result_id=job['result_id'], run_key=f"{job['id']}:{job['attempt']}",
                        status='cancelled', _connection=con)
            for job in remote_jobs:
                if job['has_trace']:
                    self.database.sync_remote_recognition_calls(con, job['job_id'])
            stopped = {job['id'] for job in jobs} | {job['job_id'] for job in remote_jobs}
            for job_id in stopped:
                self._log(con, job_id, task_id, 'cancelled', message, status='cancelled', event_at=timestamp)
            if stopped:
                self.refresh_task(con, task_id)
            return read_run_progress(con, task_id)

    def retry_danzhengtong_branch(self, job_id, remote_id, branch):
        """Keep the previous attempt and reuse all successful sibling requests."""
        if not isinstance(remote_id, str) or not remote_id or branch not in ('page', 'seal'):
            raise ValueError('请选择要重试的单证通项目')
        with self.database.connect() as con:
            con.execute('BEGIN IMMEDIATE')
            job = con.execute(f'''SELECT * FROM recognition_jobs j WHERE j.id=?
                AND j.rowid IN ({sample_job_rows_sql(show_progress=True)})''',
                (job_id,)).fetchone()
            if job is None:
                raise KeyError(job_id)
            remote = con.execute('SELECT * FROM danzhengtong_jobs WHERE id=? AND job_id=? AND active=1',
                                 (remote_id, job_id)).fetchone()
            if (remote is None or remote['status'] not in {'applied', 'failed', 'unknown'}
                    or active_job_filenames(con, [job['filename']])):
                raise ValueError('单证通任务正在处理或已更新，请刷新样单')
            result = con.execute("SELECT * FROM results WHERE id=? AND deleted_at=''", (remote['result_id'],)).fetchone()
            if result is None or not (json.loads(job['branch_snapshot_json'] or '{}').get('snapshot')):
                raise ValueError('原测试缺少可用结果，请使用对应的单证通测试方式')
            from .preservation import _has_sample_review
            if _has_sample_review(con, result, json.loads(result['result_json'])):
                raise ValueError('原结果已有人工复核，请使用对应的单证通测试方式创建新记录')
            if remote['source_hash']:
                source = self.library.source(job['filename'], connection=con)
                if hashlib.sha256(source.read_bytes()).hexdigest() != remote['source_hash']:
                    raise ValueError('样单图片已变更，请使用对应的单证通测试方式')

            state = remote_state(dict(remote))
            page = state['page']
            page_values = {key: remote[key] for key in ('file_id', 'req_uuid', 'submitted_at',
                           'submission_json', 'result_json', 'recognition_call_json', 'query_count', 'last_query_at')}
            if branch == 'page' and page.get('status') == 'failed':
                if page.get('failure_code') == 'result_timeout' and remote['req_uuid']:
                    recheck_expired_request(page)
                else:
                    page.clear()
                    page.update(status='queued', error='', next_query_at='')
                    page_values.update(file_id='', req_uuid='', submitted_at='', submission_json='{}',
                                       result_json='{}', recognition_call_json='{}', query_count=0, last_query_at='')
            elif branch == 'seal':
                failed = [child for child in state['requests'] if child.get('status') == 'failed']
                preparation_error = state.pop('preparation_error', '')
                if not failed and not preparation_error:
                    raise ValueError('没有需要重试的印章')
                if preparation_error:
                    state['prepared'] = False
                for child in failed:
                    if child.get('failure_code') == 'result_timeout' and child.get('req_uuid'):
                        recheck_expired_request(child)
                    else:
                        reset_seal_request(child)
            else:
                raise ValueError('没有需要重试的整页请求')

            state.pop('timeout_applied', None)
            state.pop('retained_remote_result', None)
            state.update(sample_branch_retry=branch, apply_failed_branches=True)
            new_id, timestamp = uuid.uuid4().hex, now_iso()
            state.setdefault('artifact_remote_id', remote_id)
            state['run_link'] = RemoteRunLink.create(new_id, LocalAttempt(job_id, job['attempt']),
                retains_local=True, replaces_remote_id=remote_id).to_json()
            aggregate = aggregate_remote(state)
            con.execute('UPDATE danzhengtong_jobs SET active=0 WHERE id=?', (remote_id,))
            con.execute('''INSERT INTO danzhengtong_jobs
                (id,job_id,created_at,updated_at,result_id,source_revision,source_hash,environment_json,plan_json,
                 seal_requests_json,status,next_query_at,error_message,file_id,req_uuid,submitted_at,submission_json,
                 result_json,recognition_call_json,query_count,last_query_at)
                VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)''',
                (new_id, job_id, timestamp, timestamp, result['id'], result_revision(result), remote['source_hash'],
                 remote['environment_json'], remote['plan_json'], json.dumps(state, ensure_ascii=False),
                 aggregate['status'], aggregate['next_query_at'], aggregate['error_message'], *page_values.values()))
            self._log(con, job_id, job['task_id'], 'dzt_retry_branch',
                      '重试单证通' + ('整页' if branch == 'page' else '印章'), status=aggregate['status'])
            self.refresh_task(con, job['task_id'])
        return {'id': new_id}

    def enqueue(self, names, options, settings):
        """Publish a whole batch atomically and exclude already active samples."""
        task_id, timestamp = uuid.uuid4().hex, now_iso()
        with self.database.connect() as con:
            con.execute("BEGIN IMMEDIATE")
            catalog = self.library.catalog(connection=con)
            if any(name not in catalog for name in names):
                raise LibraryConflict('部分样单已被删除，请刷新列表')
            busy = active_job_filenames(con, names)
            accepted = [name for name in names if name not in busy]
            if not accepted:
                return {"accepted": [], "skipped": names, "task_id": None}
            con.execute(
                "INSERT OR REPLACE INTO app_settings(key,value,updated_at) VALUES(?,?,?)",
                ("recognition_defaults", json.dumps(settings, ensure_ascii=False), timestamp),
            )
            con.execute("""INSERT INTO batch_tasks
                (id,name,created_at,updated_at,status,total,ocr_backend,seal_recognition_mode,
                 recognition_config,execution_mode)
                VALUES(?,?,?,?,?,?,?,?,?,'queue')""",
                (task_id, f"样单测试 · {len(accepted)} 张", timestamp, timestamp, "处理中",
                 len(accepted), options["ocr_backend"], options["seal_recognition_mode"],
                 json.dumps(options.get("recognition_config"))))
            for index, name in enumerate(accepted):
                job_id = uuid.uuid4().hex
                job_options = dict(options)
                mode = options.get('_sample_execution_mode')
                previous = None
                if mode in REGULAR_ONLY:
                    previous = con.execute('''SELECT r.id,json_extract(r.result_json,'$.fields') AS fields,
                            json_extract(j.branch_snapshot_json,'$.snapshot.source_hash') AS source_hash
                        FROM recognition_jobs j
                        JOIN results r ON r.id=j.result_id AND r.deleted_at=''
                        WHERE j.filename=? AND j.status IN ('succeeded','failed')
                        ORDER BY j.rowid DESC LIMIT 1''', (name,)).fetchone()
                    if previous and previous['source_hash']:
                        source = self.library.source(name, connection=con)
                        if hashlib.sha256(source.read_bytes()).hexdigest() != previous['source_hash']:
                            previous = None
                    if previous:
                        job_options['_sample_waiting_result_id'] = previous['id']
                if mode == 'qingtong':
                    fields = json.loads(previous['fields'] or '{}') if previous else {}
                    job_options['previous_fields'] = {**fields, **(catalog[name].get('fields') or {})}
                elif uses_signing_area(options['recognition_config']):
                    job_options['previous_fields'] = dict(catalog[name].get('fields') or {})
                con.execute("""INSERT INTO recognition_jobs
                    (id,task_id,client_key,filename,stored_name,status,start_requested,
                     payload_json,created_at,uploaded_at)
                    VALUES(?,?,?,?,?,'queued',1,?,?,?)""",
                    (job_id, task_id, str(index), name, f"sample:{name}",
                     json.dumps({**job_options, "sample_options": job_options}, ensure_ascii=False), timestamp, timestamp))
                if mode in DANZHENGTONG_ONLY:
                    from receipt_ocr.samples.preservation import preserve_sample_results
                    job = con.execute('SELECT * FROM recognition_jobs WHERE id=?', (job_id,)).fetchone()
                    preserve_sample_results(self, con, job)
                if mode in DANZHENGTONG_ONLY or mode in ('all', 'both'):
                    job = con.execute('SELECT * FROM recognition_jobs WHERE id=?', (job_id,)).fetchone()
                    self.ensure_remote(con, job, plan=options['recognition_config'])
                self._log(con, job_id, task_id, "submitted", "开始样单测试", name,
                          "queued", event_at=timestamp)
            self.refresh_task(con, task_id)
        return {"accepted": accepted, "skipped": [name for name in names if name in busy],
                "task_id": task_id}
