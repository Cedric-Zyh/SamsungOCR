"""Shared retry preparation and execution, independent of HTTP responses."""
from dataclasses import dataclass
import json
import uuid

from .options import resolve_recognition_options
from .plans import default_plan, validate_config
from ..domain.fields.schema import recognition_fields
from ..domain.recognition import RecognitionOptions, options_with_current_settings
from ..domain.stages import STAGES


RETRY_SCOPES = {
    'local': (),
    'qingtong': ('seal',),
    'danzhengtong_page': ('fields', 'handwriting', 'date'),
    'danzhengtong_seal': ('seal',),
}


def scoped_retry_options(scope, settings, current, *, api_enabled):
    if not isinstance(scope, str) or scope not in RETRY_SCOPES:
        raise InvalidRetrySelection('请选择有效的重试方式')
    if settings is not None:
        saved = options_with_current_settings({}, settings)
        base, backend = saved['recognition_config'], saved['ocr_backend']
    else:
        backend = current.get('ocr_backend') or 'auto'
        base = current.get('recognition_config') or default_plan(backend, 'local')
        if isinstance(base, str):
            base = json.loads(base) or default_plan(backend, 'local')
    plan = {key: base[key] for key in ('acceptance', 'seal_orientation') if key in base}
    if scope == 'local':
        for stage in STAGES:
            plan[stage] = [method for method in base.get(stage, ()) if method not in ('qingtong', 'danzhengtong')]
        if not any(plan[stage] for stage in STAGES):
            raise ValueError('当前方案未选择本地识别内容，请先在设置中选择')
    else:
        provider = 'qingtong' if scope == 'qingtong' else 'danzhengtong'
        plan.update({stage: [provider] for stage in RETRY_SCOPES[scope]})
    return RecognitionOptions(backend, 'local', validate_config(plan, api_enabled=api_enabled))


class MissingRetrySource(FileNotFoundError):
    def __init__(self, filename):
        super().__init__('原始图片不存在')
        self.filename_label = filename


class InvalidRetrySelection(ValueError):
    pass


@dataclass(frozen=True)
class PreparedRetry:
    current: dict
    source: object
    options: object


@dataclass
class ResultRetryService:
    database: object
    documents: object
    source_for_record: object
    api_enabled: bool
    jobs: object
    data_dir: object

    def prepare(self, result_id, payload, *, background=False):
        current = self.database.get_result(result_id)
        source = self.source_for_record(current)
        if source is None or not source.is_file():
            raise MissingRetrySource(current['filename'])
        settings = self.database.get_json_setting('recognition_defaults')
        if 'retry_scope' in payload:
            if not background:
                raise InvalidRetrySelection('按识别方式重试需要提交至后台')
            options = scoped_retry_options(payload['retry_scope'], settings, current, api_enabled=self.api_enabled)
            return PreparedRetry(current, source, options)
        # Preserve the existing queue default for legacy records; synchronous
        # retries can also recover the mode recorded in their old seal check.
        fallback = 'local' if background else (current.get('seal_check') or {}).get('recognition_mode')
        options = resolve_recognition_options(
            settings=settings,
            recognition_config=payload.get('recognition_config', current.get('recognition_config')),
            ocr_backend=payload.get('ocr_backend') or current.get('ocr_backend'),
            seal_recognition_mode=payload.get('seal_recognition_mode') or current.get('seal_recognition_mode') or fallback,
            api_enabled=self.api_enabled,
        )
        return PreparedRetry(current, source, options)

    def execute(self, result_id, prepared):
        current, options = prepared.current, prepared.options
        result, preview_name = self.documents.recognize(
            prepared.source, recognition_config=options.recognition_config,
            previous_fields=recognition_fields(current), filename=current['filename'],
            created_at=current['created_at'], ocr_backend=options.ocr_backend,
            seal_recognition_mode=options.seal_recognition_mode,
        )
        return self.database.replace_after_retry(result_id, result, preview_name)

    def enqueue(self, ids, payload):
        if (not isinstance(ids, list) or not ids or len(ids) > 2000
                or any(type(i) is not int or i <= 0 for i in ids)):
            raise InvalidRetrySelection('请选择有效的回单记录')
        ids = list(dict.fromkeys(ids))
        options = {}
        for result_id in ids:
            prepared = self.prepare(result_id, payload, background=True)
            source, current = prepared.source, prepared.current
            options[result_id] = {
                **prepared.options.as_dict(),
                '_stored_name': f'sample:{source.name}' if source.parent.resolve() == self.data_dir.resolve() else current['stored_name'],
            }
            if 'retry_scope' in payload:
                options[result_id].update(_record_retry_scope=payload['retry_scope'], _independent_dzt=True)
        # Validate every receipt before admitting any job; the store writes the
        # complete batch atomically and rechecks revisions in its transaction.
        return self.jobs.create_retries(uuid.uuid4().hex, ids, options)
