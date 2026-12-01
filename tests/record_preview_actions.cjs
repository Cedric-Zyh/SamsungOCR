const test = require('node:test');
const assert = require('node:assert/strict');
const {createRecordRow} = require('../static/modules/records/record_row.mjs');
const {ReceiptWorkbench} = require('../static/modules/core/workbench.mjs');
const row = createRecordRow({ReceiptWorkbench, recordsState: {selected: new Set()}});

test('uploaded, unrecognized receipts expose separate preview and start actions', () => {
  const markup = row({filename: 'same.jpg', processing_status: 'ready', processing_job: {id: 'job-1'}});
  assert.match(markup, /data-preview-job="job-1" >预览/);
  assert.match(markup, /data-job-start="job-1">开始识别/);
  assert.doesNotMatch(markup, /data-open-review/);
});

test('receipts that do not need review open the existing read-only viewer', () => {
  for (const review_status of ['无需复核', '确认通过', '确认不通过']) {
    const markup = row({id: 7, filename: 'done.jpg', review_status});
    assert.match(markup, /data-open-review="7" data-review-mode="view">查看/);
    assert.doesNotMatch(markup, /data-preview-job|>复核<\/button>|>开始识别/);
  }
});

test('the order number and primary action open manual review for each pending receipt', () => {
  for (const id of [7, 83]) {
    const markup = row({id, filename: `${id}.jpg`, final_result: '需人工复核', review_status: '待复核'});
    assert.ok(markup.includes(`data-open-review="${id}" data-review-mode="review" aria-label="复核订单 ${id}.jpg"`));
    assert.ok(markup.includes(`data-open-review="${id}" data-review-mode="review">复核</button>`));
    assert.doesNotMatch(markup, /data-review-mode="view"/);
  }
});

test('receipts waiting for provider results keep the viewer while recognition failures can be retried', () => {
  const pending = {id: 7, filename: 'done.jpg', final_result: '需人工复核', review_status: '待复核'};
  const waiting = row({...pending, danzhengtong_task: {pending: true, status: 'waiting'}});
  assert.match(waiting, /data-open-review="7" data-review-mode="view">查看/);
  const failed = row({...pending, review_issues: [{code: 'provider_failure', provider: 'danzhengtong'}]});
  assert.match(failed, /data-open-review="7" data-review-mode="view">查看/);
  assert.match(failed, /data-record-retry-menu="7"[^>]*>重试/);
  assert.doesNotMatch(failed, /data-review-mode="review"/);
});

test('saved receipts keep the same action layout while a scoped retry is running', () => {
  const markup = row({id: 7, filename: 'done.jpg', processing_status: 'running',
    processing_job: {id: 'retry-1', retry_scope: 'qingtong'}});
  assert.match(markup, /data-open-review="7" data-review-mode="view">查看/);
  assert.match(markup, /data-record-retry-menu="7"[^>]*>重试/);
  assert.match(markup, /data-more-record="7"/);
  assert.doesNotMatch(markup, /data-delete-job/);
});

test('missing uploads explain why preview is unavailable and retain the upload action', () => {
  const markup = row({filename: 'same.jpg', processing_status: 'awaiting_upload', processing_job: {id: 'missing'}});
  assert.match(markup, /data-preview-job="missing" disabled title="图片尚未上传，请先补传图片"/);
  assert.match(markup, /data-job-upload="missing">补传图片/);
});
