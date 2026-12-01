"""Pure public projections of stored remote jobs, independent of queue workers."""
from collections import Counter
import json

from ..domain.remote_tasks import uses_signing_area


PENDING = ('queued', 'submitting', 'waiting', 'received')
LABELS = {'queued': '等待提交', 'submitting': '正在提交', 'waiting': '等待结果',
          'received': '结果已取回', 'applied': '已完成', 'failed': '处理失败',
          'unknown': '提交状态待确认', 'conflict': '结果已取回，待确认', 'cancelled': '已停止跟踪'}
PUBLIC_KEYS = ('id', 'status', 'created_at', 'updated_at', 'submitted_at', 'last_query_at',
               'query_count', 'error_message', 'req_uuid', 'result_id')
PUBLIC_COLUMNS = ','.join((*PUBLIC_KEYS, 'job_id', 'lease_until', 'seal_requests_json', 'plan_json'))


def remote_public(row, *, state=None):
    if row is None:
        return None
    value = {**{key: row[key] for key in PUBLIC_KEYS},
            'label': LABELS.get(row['status'], row['status']), 'pending': row['status'] in PENDING,
            'querying': bool(row['lease_until'] and row['status'] == 'waiting'),
            'queryable': bool(row['req_uuid'] and row['status'] in {'queued', 'waiting'})}
    if 'seal_requests_json' in row.keys():
        if state is None:
            state = json.loads(row['seal_requests_json'] or '{}')
        children = state.get('requests') or []
        page = state.get('page') or {}
        page_status = 'skipped' if state.get('page_required') is False else page.get('status')
        value['queryable'] = bool(row['req_uuid'] and row['status'] in {'queued', 'waiting'}
                                  and page_status in {None, 'waiting'}) or any(
            child.get('req_uuid') and child.get('status') == 'waiting' for child in children)
        value['seal_requests'] = [{key: child.get(key) for key in ('index', 'status', 'req_uuid', 'error')}
                                  for child in children]
        value['req_uuid'] = value['req_uuid'] or next((child.get('req_uuid') for child in children if child.get('req_uuid')), '')
        if state and row['status'] != 'cancelled':
            plan = (json.loads(row['plan_json'] or '{}') or {}) if 'plan_json' in row.keys() else {}
            value['page'] = {'status': page_status or 'skipped',
                             'timed_out': page.get('failure_code') == 'result_timeout',
                             'includes_date': 'danzhengtong' in (plan.get('date') or ())}
            if page.get('input_kind') == 'signing_area' or uses_signing_area(plan):
                value['page']['input_kind'] = 'signing_area'
            if state.get('seal_required'):
                counts = Counter(child.get('status') for child in children)
                value['stamps'] = {
                    'total': len(children) - counts['skipped'], 'completed': counts['completed'] + counts['received'],
                    'waiting': counts['waiting'], 'queued': counts['queued'],
                    'submitting': counts['uploading'] + counts['submitting'],
                    'timed_out': [child.get('index', index) + 1 for index, child in enumerate(children)
                                  if child.get('failure_code') == 'result_timeout'],
                    'failed': counts['failed'], 'unknown': bool(counts['unknown']),
                    'preparation_failed': bool(state.get('preparation_error')), 'prepared': bool(state.get('prepared')),
                }
    return value
