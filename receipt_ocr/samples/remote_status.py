"""Sample-facing status for the independent single-document requests."""
import json

from receipt_ocr.domain.remote_tasks import RESULT_WAIT_TIMEOUT_ERROR
from receipt_ocr.persistence.job_views import remote_public


COMPLETED = {'completed', 'received'}


def sample_remote_status(row):
    if row['status'] == 'cancelled':
        return remote_public(row, state={})
    state = json.loads(row['seal_requests_json'] or '{}')
    public = remote_public(row, state=state)
    if not state:
        return public
    page = public['page']
    stamps = public.get('stamps', {})
    page_failed = page['status'] == 'failed'
    seal_failed = stamps.get('failed') or stamps.get('preparation_failed')
    terminal = row['status'] in {'applied', 'failed', 'unknown'}
    can_retry = terminal and not row['lease_until'] and row['result_id'] is not None
    page['retryable'] = bool(can_retry and page_failed)
    if page.get('input_kind') == 'signing_area' and page_failed and not public['error_message']:
        public['error_message'] = (state.get('page') or {}).get('error', '')
    if state.get('sample_branch_retry'):
        public['rechecking'] = public['pending']
    if stamps:
        stamps['retryable'] = bool(can_retry and seal_failed)
    public['branch_failed'] = terminal and bool(page_failed or page['status'] == 'unknown' or seal_failed or stamps.get('unknown'))
    public['partial'] = public['branch_failed'] and bool(page['status'] in COMPLETED or stamps.get('completed'))
    return public


def describe_cancelled(result, stages):
    message = '单证通识别已结束'
    for stage in stages:
        for variant in result['recognition_variants'][stage]:
            if variant.get('method') == 'danzhengtong' and variant.get('pending'):
                variant.pop('pending')
        result.setdefault('recognition_status', {})[stage] = message
    for key in ('overall', 'final_result'):
        if result.get(key) == '待结果':
            result[key] = '需人工复核'
    result['review_reasons'] = [message if value == '等待单证通结果' else value
                                for value in result.get('review_reasons') or []]
    for item in result.get('review_issues') or []:
        if item.get('code') == 'provider_pending' and item.get('provider') == 'danzhengtong':
            item.update(code='provider_cancelled', message=message)


def describe_timeouts(result, remote):
    """Replace the legacy generic message in the sample detail display."""
    if not remote:
        return
    labels = []
    if remote.get('page', {}).get('timed_out'):
        labels.append('签收区（含日期）' if remote['page'].get('input_kind') == 'signing_area' else '整页（含日期）')
    stamps = remote.get('stamps', {}).get('timed_out', [])
    if stamps:
        labels.append('印章（第' + '、'.join(map(str, stamps)) + '枚）')
    if not labels:
        return
    message = '单证通' + '、'.join(labels) + '等待结果超时（5 分钟）'
    for item in result.get('review_issues') or []:
        if item.get('message') == RESULT_WAIT_TIMEOUT_ERROR:
            item['message'] = message
    if RESULT_WAIT_TIMEOUT_ERROR in (result.get('review_reasons') or []):
        result['review_reasons'] = [message if value == RESULT_WAIT_TIMEOUT_ERROR else value
                                    for value in result['review_reasons']]
