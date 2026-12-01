"""Editable sample labels, kept separate from recognition results."""
from copy import deepcopy
from datetime import date
import hashlib
import json

from receipt_ocr.domain.fields.schema import OUTPUT_FIELDS
from receipt_ocr.domain.parsing import parse_date
from receipt_ocr.domain.saved_evidence import SavedStageEvidence
from receipt_ocr.evaluation import GROUND_TRUTH_FIELDS
from receipt_ocr.domain.sample_problems import (
    PROBLEM_GROUPS, PROBLEM_TYPES, SAMPLE_FEATURES, resolve_problem_annotations, update_problem_annotations,
)
from receipt_ocr.domain.problem_suggestions import suggest_problems
from receipt_ocr.providers.registry import PROVIDERS
from .library import LibraryConflict
from .result_filters import is_current_sample_result, project_sample_seal_result


def annotation_revision(entry):
    return hashlib.sha256(json.dumps(entry, ensure_ascii=False, sort_keys=True).encode()).hexdigest()


class SampleAnnotations:
    def __init__(self, library):
        self.library, self.database = library, library.database

    def snapshot(self, filename, result_id=None):
        with self.database.connect() as con:
            con.execute('BEGIN')
            entry = self.library.catalog(include_deleted=True, connection=con).get(filename)
            history = [dict(row) for row in con.execute(
                'SELECT * FROM ground_truth_history WHERE filename=? ORDER BY id DESC LIMIT 100',
                (filename,))]
            context = self._problem_context(con, result_id) if result_id is not None else {}
            machine = self.database.get_result(result_id, _connection=con) if result_id is not None else {}
        reviews = (entry or {}).get('problem_reviews')
        machine_summary = project_sample_seal_result(machine).get('seal_check') or {}
        return {'filename': filename, 'exists': entry is not None, 'entry': entry,
                'revision': annotation_revision(entry), 'history': history,
                **resolve_problem_annotations(entry or {}, result_id),
                'problem_options': {'types': list(PROBLEM_TYPES), 'features': list(SAMPLE_FEATURES),
                                    'groups': [{'label': label, 'types': list(types)}
                                               for label, types in PROBLEM_GROUPS]},
                'problem_result_summary': {
                    'seal_status': machine_summary.get('status') or '未形成结论',
                    'seal_reliable': machine_summary.get('reliable') is True,
                },
                'problem_suggestions': suggest_problems(entry or {}, machine),
                'problem_review_saved': isinstance(reviews, dict) and str(result_id) in reviews,
                'problem_context': context}

    @staticmethod
    def _problem_context(con, result_id):
        job = con.execute('''SELECT j.*, b.name AS task_name FROM recognition_jobs j
            LEFT JOIN batch_tasks b ON b.id=j.task_id WHERE j.result_id=? ORDER BY j.rowid DESC LIMIT 1''',
            (result_id,)).fetchone()
        if job is None:
            return {'result_id': result_id, 'task_id': '', 'task_name': '', 'tested_at': '', 'methods': []}
        try:
            payload = json.loads(job['payload_json'] or '{}')
        except (ValueError, TypeError):
            payload = {}
        payload = payload if isinstance(payload, dict) else {}
        options = payload.get('sample_options')
        options = options if isinstance(options, dict) else payload
        config = options.get('recognition_config')
        config = config if isinstance(config, dict) else {}
        methods = []
        for stage, label in (('fields', '字段'), ('products', '商品'), ('handwriting', '手写'),
                             ('date', '日期'), ('seal', '印章')):
            selected = config.get(stage)
            for method in selected if isinstance(selected, list) else []:
                if not isinstance(method, str):
                    continue
                provider = PROVIDERS.get(method)
                methods.append(f'{label}：{provider.label if provider else method}')
        return {'result_id': result_id, 'task_id': job['task_id'], 'task_name': job['task_name'] or '',
                'tested_at': job['finished_at'] or job['started_at'] or job['created_at'], 'methods': methods}

    def save(self, result_id, payload):
        if not isinstance(payload, dict):
            raise ValueError('请提供有效的样单标注')
        with self.database.connect() as con:
            con.execute('BEGIN IMMEDIATE')
            filename = self.database.get_result(result_id, _connection=con)['filename']
            if not is_current_sample_result(con, result_id):
                raise LibraryConflict('样单已有新的测试结果，请打开最新结果后保存标注')
            before = self.library.catalog(connection=con).get(filename)
            if before is None:
                raise KeyError(filename)
            if payload.get('revision') != annotation_revision(before):
                raise LibraryConflict('样单标注已在其他窗口更新，请重新打开样单后核对')
            after = self._updated(before, payload)
            update_problem_annotations(after, payload, result_id=result_id,
                                       context=self._problem_context(con, result_id))
            if after != before:
                self._record(con, filename, result_id, before, after, action='保存样单标注与备注',
                             note=after.get('human_note', ''))
        return self.snapshot(filename, result_id)

    def annotate_matched_date(self, con, filename, result_id, result):
        variants = (result.get('recognition_variants') or {}).get('date') or []
        variant = next((item for item in variants if item.get('method') == 'danzhengtong'), None)
        if variant is None:
            return
        evidence = SavedStageEvidence.from_variant('date', variant, result)
        check = evidence.check
        if not evidence.real_provider or check.get('status') != '匹配' or check.get('reliable') is not True:
            return
        actual = check.get('actual')
        parsed = parse_date(actual) if isinstance(actual, str) else None
        if parsed is None or parsed.isoformat() != actual or check.get('required') != actual:
            return
        before = self.library.entry(filename, connection=con)
        if before is None or any(key in before for key in ('date_present', 'actual_date', 'date_annotation_source')):
            return
        required = parse_date(str((before.get('fields') or {}).get('要求到货') or ''))
        if required is not None and required.isoformat() != actual:
            return
        # Older saves removed both keys when a user cleared a date.
        if con.execute('''SELECT 1 FROM ground_truth_history WHERE filename=? AND action='保存样单标注与备注'
                AND (json_type(before_json,'$.date_present') IS NOT NULL OR json_type(before_json,'$.actual_date') IS NOT NULL)
                AND json_type(after_json,'$.date_present') IS NULL AND json_type(after_json,'$.actual_date') IS NULL
                LIMIT 1''', (filename,)).fetchone():
            return
        after = {**before, 'date_present': True, 'actual_date': actual, 'date_annotation_source': 'danzhengtong'}
        self._record(con, filename, result_id, before, after, action='单证通自动标注签收日期')

    def _record(self, con, filename, result_id, before, after, *, action, note=''):
        con.execute('''INSERT INTO sample_library(filename,entry_json) VALUES(?,?)
            ON CONFLICT(filename) DO UPDATE SET entry_json=excluded.entry_json''',
            (filename, json.dumps(after, ensure_ascii=False)))
        self.database.record_ground_truth_change(filename=filename, result_id=result_id, before=before, after=after,
                                                 note=note, action=action, _connection=con)

    @staticmethod
    def _updated(before, payload):
        after = deepcopy(before)
        if 'fields' in payload:
            fields = payload['fields']
            allowed = set(OUTPUT_FIELDS) | set(GROUND_TRUTH_FIELDS)
            if not isinstance(fields, dict) or any(key not in allowed for key in fields):
                raise ValueError('样单标注字段无效')
            target = after.setdefault('fields', {})
            for name, value in fields.items():
                if not isinstance(value, str) or len(value) > 2000:
                    raise ValueError(f'{name}最多 2000 字')
                target[name] = value.strip()
        if 'date_present' in payload:
            present = payload['date_present']
            if present is not None and not isinstance(present, bool):
                raise ValueError('请选择日期是否填写')
            actual = payload.get('actual_date', '')
            if not isinstance(actual, str):
                raise ValueError('实际签收日期无效')
            actual = actual.strip()
            if present is True:
                try:
                    if date.fromisoformat(actual).isoformat() != actual:
                        raise ValueError()
                except ValueError:
                    raise ValueError('请填写有效的实际签收日期') from None
                after.update(date_present=True, actual_date=actual)
            elif actual:
                raise ValueError('未填写日期或暂未标注时，实际签收日期应为空')
            elif present is False:
                after.update(date_present=False, actual_date='')
            else:
                after.pop('date_present', None)
                after.pop('actual_date', None)
            if present is None and any(key in before for key in ('date_present', 'actual_date', 'date_annotation_source')):
                after['date_annotation_source'] = 'manual'
            elif present is not None:
                after.pop('date_annotation_source', None)
        if 'seal_should_match' in payload:
            match = payload['seal_should_match']
            if match is None:
                after.pop('seal_should_match', None)
            elif isinstance(match, bool):
                after['seal_should_match'] = match
            else:
                raise ValueError('请选择印章是否应匹配')
        for key, limit, label in [('human_note', 5000, '人工备注'), ('error_type', 200, '错误类型')]:
            if key in payload:
                value = payload[key]
                if not isinstance(value, str) or len(value) > limit:
                    raise ValueError(f'{label}最多 {limit} 字')
                after[key] = value.strip()
        return after
