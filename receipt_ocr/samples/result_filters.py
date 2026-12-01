"""Compact, independent channel summaries for sample-library result filters.

Only scalar evidence is selected from stored JSON; images, OCR observations and
provider payloads never travel with a polling request for the sample grid.
"""
import json
from copy import deepcopy

from receipt_ocr.domain.parsing.parsing_dates import parse_date
from receipt_ocr.domain.sample_date_annotation import confirmed_sample_date
from receipt_ocr.domain.sample_seal_decision import (
    SAMPLE_SEAL_DECISIONS, sample_seal_decision, sample_warehouse_code_adjustment,
)
from receipt_ocr.domain.parsing.parsing_seals import compare_seal_text_strict
from receipt_ocr.domain.stages import STAGES
from .channel_filters import RECOGNITION_SOURCES, date_source_filters, signature_source_filters


SEAL_SOURCES = [
    {"key": "combined", "label": "综合结果"},
    {"key": "qingtong_template", "label": "清瞳 · 印章模板"},
    {"key": "qingtong_ocr", "label": "清瞳 · 文字 OCR"},
    {"key": "local:paddle_v6", "label": "本地 · PP-OCRv6"},
    {"key": "local:paddle_seal", "label": "本地 · 印章专用 OCR"},
    {"key": "danzhengtong", "label": "单证通"},
    {"key": "local:legacy_local", "label": "本地 · 历史结果"},
]


def _scalar_sql(source, path, function='json_extract'):
    expression = f"{function}({source},'{path}')"
    if not path.isascii():
        # Older SQLite JSON readers compare property spelling literally: both
        # Chinese keys and legacy \u-escaped keys occur in stored results.
        escaped = '.'.join(json.dumps(part) if not part.isascii() else part for part in path.split('.'))
        expression = f"COALESCE({expression},{function}({source},'{escaped}'))"
    return expression


def _object_sql(root, fields):
    parts = []
    for key, value in fields.items():
        path = f"{root}.{key}"
        expression = _object_sql(path, value) if isinstance(value, dict) else _scalar_sql('r.result_json', path)
        parts.extend([f"'{key}'", expression])
    return 'json_object(' + ','.join(parts) + ')'


_TEXT_CHECK = {
    **dict.fromkeys(('status', 'recognized', 'display_text', 'reliable', 'backend', 'source',
                    'recognition_mode', 'requirement', 'comparison_policy', 'human_confirmed_match',
                    'simulated')),
    'receiving_review': {'required': None},
}
_SEAL_CHECK = {
    **_TEXT_CHECK, 'local_channel': _TEXT_CHECK,
    'dual_check': {'selected': {
        'template': {'label': None, 'status': None, 'matched': None, 'requirement_match': {'status': None}},
        'ocr': {'text': None, 'status': None, 'matched': None, 'comparison': {'status': None}},
    }},
}
# This is static SQL, assembled only from the constant field allowlists above.
_DATE_CHECK = dict.fromkeys(('status', 'actual', 'source', 'backend'))
_EXECUTION = dict.fromkeys(('pending', 'error', 'status', 'execution_status', 'simulated', 'mode'))
_DATE_VARIANT_FIELDS = {**_EXECUTION, 'method': None, 'details': {
    **_EXECUTION, 'date_check': _DATE_CHECK, 'danzhengtong': _EXECUTION}}
_HANDWRITING_VARIANT_FIELDS = {**_EXECUTION, 'method': None, 'value': {'仓库接收人': None}, 'details': {
    **_EXECUTION, 'handwriting_fields': {'仓库接收人': None},
    'fields': {'仓库联系人': None, '仓库接收人': None},
    'handwriting_metadata': {'仓库接收人': _EXECUTION},
    'handwriting_check': _EXECUTION, 'danzhengtong': _EXECUTION}}
_HANDWRITING_OBSERVED_SQL = (
    "(json_type(v.value,'$.details.handwriting_fields')='object'"
    " OR json_type(v.value,'$.value')='object'"
    f" OR {_scalar_sql('v.value', '$.details.fields.仓库接收人', 'json_type')}='text')"
)
_VARIANT_FIELDS = {'method': None, 'error': None, 'details': {'seal_check': _SEAL_CHECK}}
_STAGE_VARIANT_FIELDS = {'seal': _VARIANT_FIELDS, 'date': _DATE_VARIANT_FIELDS,
                         'handwriting': _HANDWRITING_VARIANT_FIELDS}


def _filter_variant_sql(stage, fields):
    projected = _object_sql('$', fields).replace('r.result_json', 'v.value')
    if stage == 'handwriting':
        projected = f"json_set({projected},'$._observed',COALESCE({_HANDWRITING_OBSERVED_SQL},0))"
    return ("json((SELECT json_group_array(" + projected + ") FROM json_each(r.result_json,"
            + f"'$.recognition_variants.{stage}') v))")


FILTER_RESULT_SQL = (
    "json_object('recognition_config',json_extract(r.result_json,'$.recognition_config'),"
    "'date_check'," + _object_sql('$.date_check', _DATE_CHECK) + ','
    "'seal_check'," + _object_sql('$.seal_check', _SEAL_CHECK) + ','
    "'recognition_variants',json_object("
    + ','.join(f"'{stage}',{_filter_variant_sql(stage, fields)}"
               for stage, fields in _STAGE_VARIANT_FIELDS.items()) + '))'
)


def _projection_paths(root, fields):
    return [path for key, value in fields.items()
            for path in (_projection_paths(f'{root}.{key}', value) if isinstance(value, dict)
                         else [f'{root}.{key}'])]


def _extract_sql(source, paths):
    # All paths come from the static allowlists, never request parameters.
    expression = f"json_extract({source}," + ','.join(f"'{path}'" for path in paths) + ')'
    alternate_keys = [value for index, path in enumerate(paths) if not path.isascii()
                      for value in (f"'$[{index}]'", _scalar_sql(source, path))]
    return 'json_set(' + expression + ',' + ','.join(alternate_keys) + ')' if alternate_keys else expression


def _list_projection_sql():
    # json_each parses the image-heavy original once. Each selected check or
    # variant then uses one multi-path extraction, instead of one per scalar.
    # JSON-encoding the CASE result preserves objects and scalar string values.
    cases = {
        key: "CASE WHEN p.type IN ('object','array') THEN p.value ELSE json_quote(p.value) END"
        for key in ('fields', 'signature_check', 'recognition_config')
    }
    for key, fields in (('date_check', _DATE_CHECK), ('seal_check', _SEAL_CHECK)):
        cases[key] = ("CASE WHEN p.type IN ('object','array') THEN "
                      + _extract_sql('p.value', _projection_paths('$', fields)) + ' END')
    stages = []
    for stage, fields in _STAGE_VARIANT_FIELDS.items():
        values = _extract_sql('v.value', _projection_paths('$', fields))
        if stage == 'handwriting':
            values = f"json_insert({values},'$[#]',COALESCE({_HANDWRITING_OBSERVED_SQL},0))"
        stages.extend([f"'{stage}'", f"json((SELECT json_group_array({values}) FROM json_each(p.value,'$.{stage}') v))"])
    cases['recognition_variants'] = (
        "CASE WHEN p.type IN ('object','array') THEN json_object(" + ','.join(stages) + ") ELSE '{}' END")
    return (
        '(SELECT json_group_object(p.key,json(CASE p.key '
        + ' '.join(f"WHEN '{key}' THEN {expression}" for key, expression in cases.items())
        + ' END)) FROM json_each(r.result_json) p WHERE p.key IN ('
        + ','.join(f"'{key}'" for key in cases) + '))'
    )


LIST_RESULT_SQL = _list_projection_sql()
# Prefer the latest saved result for evaluation. In the list, an active job
# takes priority for its progress and can display the latest committed result.
CURRENT_SAMPLE_JOB_ROW_SQL = """MAX(CASE WHEN saved.id IS NOT NULL THEN candidate.rowid END)"""
_ACTIVE_SAMPLE_JOB_ROW_SQL = """MAX(CASE WHEN candidate.status IN
    ('awaiting_upload','queued','running') THEN candidate.rowid END)"""
_UNSAVED_SAMPLE_JOB_ROW_SQL = """MAX(CASE WHEN candidate.status<>'cancelled'
    AND candidate.result_id IS NULL THEN candidate.rowid END)"""


def sample_job_rows_sql(*, show_progress=False):
    rows = [CURRENT_SAMPLE_JOB_ROW_SQL, _UNSAVED_SAMPLE_JOB_ROW_SQL]
    if show_progress:
        rows.insert(0, _ACTIVE_SAMPLE_JOB_ROW_SQL)
    return f"""SELECT COALESCE({', '.join(rows)})
        FROM recognition_jobs candidate
        LEFT JOIN results saved ON saved.id=candidate.result_id AND saved.deleted_at=''
        GROUP BY candidate.filename"""


def is_current_sample_result(con, result_id):
    return con.execute(f"""SELECT 1 FROM recognition_jobs j
        WHERE j.result_id=? AND j.rowid IN ({sample_job_rows_sql()})""", (result_id,)).fetchone() is not None


def sample_recognition_config(options, result):
    saved = result.get('recognition_config')
    # Some legacy results saved acceptance rules without a provider plan.
    if isinstance(saved, dict) and any(isinstance(saved.get(stage), list) for stage in STAGES):
        return saved
    planned = options.get('recognition_config')
    return planned if isinstance(planned, dict) else None


# An active job still displays the latest saved result for the sample.
DISPLAY_RESULT_ID_SQL = """COALESCE(j.result_id, CASE
    WHEN j.status IN ('awaiting_upload','queued','running') THEN CASE
        WHEN json_extract(j.payload_json,'$._sample_execution_mode') IN ('local','qingtong')
        THEN json_extract(j.payload_json,'$._sample_waiting_result_id')
        ELSE (
            SELECT prior.result_id FROM recognition_jobs prior
            JOIN results saved ON saved.id=prior.result_id AND saved.deleted_at=''
            WHERE prior.filename=j.filename AND prior.rowid<j.rowid
            ORDER BY prior.rowid DESC LIMIT 1
        )
    END
    END)"""


def _restore_projection(values, fields):
    restored = {}
    for key, child in fields.items():
        if isinstance(child, dict):
            restored[key] = _restore_projection(values, child)
        else:
            value = next(values)
            # Single-path SQLite json_extract (the old projection) represents
            # JSON true/false as 1/0, whereas multi-path extraction retains bools.
            restored[key] = int(value) if isinstance(value, bool) else value
    return restored


def decode_list_result(value):
    """Rebuild only allowlisted listing evidence from compact SQL arrays."""
    projected = json.loads(value)
    result = {key: projected.get(key) for key in ('fields', 'signature_check', 'recognition_config')}
    for key, fields in (('date_check', _DATE_CHECK), ('seal_check', _SEAL_CHECK)):
        values = projected.get(key) or [None] * len(_projection_paths('$', fields))
        result[key] = _restore_projection(iter(values), fields)
    result['recognition_variants'] = {}
    for stage, fields in _STAGE_VARIANT_FIELDS.items():
        variants = []
        for values in (projected.get('recognition_variants') or {}).get(stage) or []:
            values = list(values or [None] * len(_projection_paths('$', fields)))
            observed = values.pop() if stage == 'handwriting' else None
            variant = _restore_projection(iter(values), fields)
            if stage == 'handwriting':
                variant['_observed'] = observed
            variants.append(variant)
        result['recognition_variants'][stage] = variants
    return result


def _present(check):
    return any(check.get(key) is not None for key in ('status', 'actual', 'recognized', 'display_text', 'label', 'text'))


def _accuracy(truth, kind, state, value):
    expected = confirmed_sample_date(truth) if kind == 'date' else truth.get('seal_should_match')
    annotated = expected is not None if kind == 'date' else isinstance(expected, bool)
    if not annotated:
        return '待标注'
    if state in {'未测试', '测试中', '未运行', '调用失败', '缺少结果'}:
        return '未评估'
    if kind == 'date':
        normalized = lambda text: parse_date(str(text)) or str(text or '').strip()
        return '正确' if normalized(value) == normalized(expected) else '错误'
    if not value or state not in {'匹配', '不匹配', '部分匹配'}:
        return '未评估'
    return '正确' if (state == '匹配') == expected and state != '部分匹配' else '错误'


def _channel(check, *, value='', job=None, enabled=None, error='', truth=None, kind='seal', requirement=''):
    check, job = check or {}, job or {}
    status = job.get('status')
    value = str(value or '').strip()
    if not status:
        state, value = '未测试', ''
    elif enabled is False:
        state, value = '未运行', ''
    elif status in {'queued', 'running', 'awaiting_upload'}:
        state, value = '测试中', ''
    elif error or check.get('status') == '识别失败' or (status == 'failed' and not _present(check)):
        state = '调用失败'
    elif not _present(check):
        state, value = '缺少结果', ''
    elif check.get('status') in {'未执行', '未运行'}:
        state, value = '未运行', ''
    elif not value:
        state = '不匹配' if kind == 'seal' else '未识别'
    elif kind == 'seal':
        state = sample_seal_decision(check, requirement=requirement, value=value)
    else:
        state = check.get('status') or '需人工复核'
        if state in {'待确认', '匹配待确认'}:
            state = '需人工复核'
    return {'state': state, 'value': value, 'recognized': bool(value),
            'accuracy': _accuracy(truth or {}, kind, state, value)}


def sample_result_filters(job, truth, *, result=None):
    """Use only this job's evidence, including each provider's own verdict."""
    if result is None:
        result = json.loads(job.get('filter_result') or '{}')
    if job.get('retained_waiting'):
        job = {**job, 'status': 'succeeded'}
    options = json.loads(job.get('payload_json') or '{}')
    options = options.get('sample_options') or options
    config = sample_recognition_config(options, result)
    primary = result.get('seal_check') or {}
    date_check = result.get('date_check') or {}
    variants = {v.get('method'): v for v in (result.get('recognition_variants') or {}).get('seal') or []}
    methods = set(config.get('seal') or []) if config is not None else set(variants)
    local = primary.get('local_channel') or {}
    if config is None:
        mode = options.get('seal_recognition_mode') or primary.get('recognition_mode')
        selected = (primary.get('dual_check') or {}).get('selected') or {}
        if mode in {'qingtong', 'qingtong_only'} or any(_present(selected.get(key) or {}) for key in ('template', 'ocr')):
            methods.add('qingtong')
        if _present(local):
            methods.add('legacy_local')
        elif mode == 'local' or str(primary.get('backend') or '').startswith('本地'):
            methods.add('legacy_local')
        elif mode == 'danzhengtong' or any('单证通' in str(primary.get(key) or '') for key in ('backend', 'source')):
            methods.add('danzhengtong')
    def enabled(method):
        return method in methods
    def cell(check, value='', **kwargs):
        requirement = ((result.get('fields') or {}).get('签章要求')
                       or (truth.get('fields') or {}).get('签章要求') or '')
        return _channel(check, value=value, job=job, truth=truth, requirement=requirement, **kwargs)
    def text(check):
        return check.get('recognized') or check.get('display_text') or ''
    seals = {'combined': cell(primary, text(primary), enabled=bool(methods) if config is not None else None)}
    remote_variant = variants.get('qingtong') or {}
    remote = (remote_variant.get('details') or {}).get('seal_check') or (primary if not variants else {})
    selected = (remote.get('dual_check') or {}).get('selected') or {}
    remote_error = remote_variant.get('error') or ('清瞳识别失败' if remote.get('status') == '识别失败' else '')
    for key, field, comparison in [('template', 'label', 'requirement_match'), ('ocr', 'text', 'comparison')]:
        reading = selected.get(key) or {}
        check = {**reading, **{k: v for k, v in (reading.get(comparison) or {}).items() if v is not None}}
        if not check.get('status') and isinstance(reading.get('matched'), (bool, int)):
            check['status'] = '匹配' if reading['matched'] else '不匹配'
        seals['qingtong_' + key] = cell(check, reading.get(field), enabled=enabled('qingtong'), error=remote_error)
    for method in ('paddle_v6', 'paddle_seal', 'danzhengtong', 'legacy_local'):
        variant = variants.get(method) or {}
        check = (variant.get('details') or {}).get('seal_check') or {}
        if not variants:
            if method == 'legacy_local' or method in methods and method.startswith('paddle'):
                check = local if _present(local) else primary if not enabled('qingtong') else {}
            elif method == 'danzhengtong' and enabled(method):
                check = primary
        check = check.get('local_channel') if _present(check.get('local_channel') or {}) else check
        key = method if method == 'danzhengtong' else 'local:' + method
        seals[key] = cell(check, text(check), enabled=enabled(method), error=variant.get('error') or '')
    # An unresolved standard check must not freeze the displayed OCR source.
    # Keep explicit human/shape rejections, and cap unresolved shape evidence
    # at partial even when another channel supplies fully matching text.
    human = primary.get('human_confirmed_match')
    standard_pending = (primary.get('comparison_policy') == 'manual_standard_text_and_shape'
                        and primary.get('status') != '匹配')
    fixed = ((isinstance(human, (bool, int)) and human in (0, 1))
             or (standard_pending and primary.get('status') == '不匹配'))
    selected_source = 'combined'
    if not fixed:
        remote_summary = cell(remote, text(remote), enabled=enabled('qingtong'), error=remote_error)
        candidates = [(key, current) for key, current in [*seals.items(), ('qingtong', remote_summary)]
                      if current['state'] in SAMPLE_SEAL_DECISIONS]
        if candidates:
            rank = {'匹配': 3, '部分匹配': 2, '不匹配': 1}
            requirement = ((result.get('fields') or {}).get('签章要求')
                           or (truth.get('fields') or {}).get('签章要求') or primary.get('requirement') or '')
            def display_rank(item):
                current = item[1]
                # Two partial readings may differ only because a later OCR
                # omitted an already observed number. Keep the fuller display
                # without promoting a withheld identity to a verified match.
                comparison = (compare_seal_text_strict(requirement, [current['value']])
                              if requirement and current['state'] == '部分匹配' else {})
                return (rank[current['state']], comparison.get('requirement_coverage', 0),
                        comparison.get('score', 0))
            selected_source, selected = max(candidates, key=display_rank)
            seals['combined'] = dict(selected)
            if standard_pending and selected['state'] == '匹配':
                seals['combined'].update(state='部分匹配',
                    accuracy=_accuracy(truth, 'seal', '部分匹配', selected['value']))
    seals['combined']['source_key'] = selected_source
    date = cell(date_check, date_check.get('actual'), kind='date',
                enabled=bool(config.get('date')) if config is not None else None)
    return {'date': date, 'dates': date_source_filters(result, job, config, date, cell),
            'signatures': signature_source_filters(result, job, config), 'seals': seals}


def _seal_display_source(result, source_key):
    """Resolve display metadata without adopting withheld stamp identities."""
    primary = result.get('seal_check') or {}
    variants = {v.get('method'): v for v in (result.get('recognition_variants') or {}).get('seal') or []}
    if source_key.startswith('qingtong'):
        remote = ((variants.get('qingtong') or {}).get('details') or {}).get('seal_check') or primary
        if source_key == 'qingtong':
            return remote
        name = source_key.removeprefix('qingtong_')
        reading = ((remote.get('dual_check') or {}).get('selected') or {}).get(name) or {}
        comparison = reading.get('requirement_match' if name == 'template' else 'comparison') or {}
        return {**reading, **comparison,
                'source': '清瞳 · 印章模板识别' if name == 'template' else '清瞳 · 印章文字 OCR',
                'backend': remote.get('backend') or '清瞳印章 API'}
    method = source_key.removeprefix('local:')
    check = ((variants.get(method) or {}).get('details') or {}).get('seal_check') or {}
    if not variants:
        check = primary.get('local_channel') or primary
    return check.get('local_channel') if _present(check.get('local_channel') or {}) else check


def project_sample_seal_result(result):
    """Adapt sample detail views without rewriting saved OCR or receipt rules."""
    result = deepcopy(result)
    filters = sample_result_filters({'status': 'succeeded'}, {}, result=result)
    requirement = (result.get('fields') or {}).get('签章要求') or ''
    messages = {'匹配': '印章匹配', '部分匹配': '印章文字部分匹配', '不匹配': '印章不匹配'}

    def code_note(check, value=None):
        if not sample_warehouse_code_adjustment(check, requirement=requirement, value=value):
            return
        text = value if value is not None else check.get('recognized') or check.get('display_text') or ''
        comparison = compare_seal_text_strict(requirement or check.get('requirement') or '', [text])
        check.update(field_comparison=comparison['field_comparison'],
                     comparison_policy=comparison['comparison_policy'], message=comparison['message'])

    def normalize(check, value=None):
        if not check or check.get('status') in {'识别失败', '未运行', '未执行'}:
            return
        decision = sample_seal_decision(check, requirement=requirement, value=value)
        check.update(status=decision, message=messages[decision])
        code_note(check, value)

    def remote_notes(check):
        selected = (check.get('dual_check') or {}).get('selected') or {}
        for name, field, comparison_key in [('template', 'label', 'requirement_match'),
                                             ('ocr', 'text', 'comparison')]:
            reading = selected.get(name) or {}
            comparison = reading.get(comparison_key)
            if not isinstance(comparison, dict) or check.get('status') == '识别失败':
                continue
            if not sample_warehouse_code_adjustment(
                    comparison, requirement=requirement, value=reading.get(field) or ''):
                continue
            normalize(comparison, reading.get(field) or '')
            if comparison.get('status') in SAMPLE_SEAL_DECISIONS:
                reading.update(status=comparison['status'], matched=comparison['status'] == '匹配')

    primary = result.get('seal_check') or {}
    for variant in (result.get('recognition_variants') or {}).get('seal') or []:
        check = (variant.get('details') or {}).get('seal_check') or {}
        normalize(check)
        normalize(check.get('local_channel') or {})
        remote_notes(check)
    for key in ('local_channel', 'qingtong_channel'):
        normalize(primary.get(key) or {})
        remote_notes(primary.get(key) or {})
    remote_notes(primary)
    combined = filters['seals']['combined']
    if combined['state'] in SAMPLE_SEAL_DECISIONS:
        message = messages[combined['state']]
        if primary.get('comparison_policy') == 'manual_standard_text_and_shape':
            if combined['source_key'] == 'combined' and combined['state'] in {'匹配', '不匹配'}:
                message = primary.get('message') or message
            elif (combined['state'] == '部分匹配'
                    and compare_seal_text_strict(requirement, [combined['value']])['status'] == '匹配'):
                message = '文字匹配，标准章核验待确认'
        if combined['source_key'] != 'combined':
            selected = _seal_display_source(result, combined['source_key'])
            for key in ('score', 'confidence', 'requirement_coverage', 'company_score',
                        'company_conflict', 'field_comparison', 'receiving_review'):
                if key in selected:
                    primary[key] = deepcopy(selected[key])
                else:
                    primary.pop(key, None)
            primary['source'] = selected.get('source') or selected.get('backend') or ''
            primary['backend'] = selected.get('backend') or primary['source']
            if isinstance(primary.get('provider_comparison'), dict):
                primary['provider_comparison']['selected_source'] = primary['source']
        primary.update(status=combined['state'], recognized=combined['value'],
                       display_text=combined['value'], message=message,
                       reliable=combined['state'] == '匹配', sample_decision_policy='any_matching_channel')
        result['seal_check'] = primary
        code_note(primary, combined['value'])
        if combined['state'] == '匹配' and isinstance(result.get('review_issues'), list):
            result['review_issues'] = [entry for entry in result['review_issues']
                                       if entry.get('scope') != 'seal' or entry.get('code') == 'provider_failure']
            result['review_reasons'] = list(dict.fromkeys(entry['message'] for entry in result['review_issues']))
    return result
