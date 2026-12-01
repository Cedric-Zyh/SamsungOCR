const assert = require('node:assert/strict');
const test = require('node:test');
const {reviewReadiness, reviewKeyboardAction, normalizedReviewDate} = require('../static/modules/review/review_readiness.mjs');
const {createReviewImage} = require('../static/modules/review/review_image.mjs');
const {createReview} = require('../static/modules/review/review.mjs');
const {dateAuditText, sealEvidenceMarkup} = require('../static/modules/review/review_provider_evidence.mjs');

test('remote seal evidence keeps returned colour and type alongside literal text', () => {
  const html = sealEvidenceMarkup({seal_check: {backend: '单证通', recognized: '测试公司 收发货专用章',
    status: '匹配', provider_color: '蓝色', provider_seal_type: '<椭圆章>'}});
  assert.match(html, /测试公司 收发货专用章/);
  assert.match(html, /颜色：蓝色/);
  assert.match(html, /类型：&lt;椭圆章&gt;/);
  assert.doesNotMatch(html, /<椭圆章>/);
});

test('sample seal matching is not converted into manual confirmation by reliability metadata', () => {
  const item = {sample_center:true,seal_check:{backend:'本地 PaddleOCR PP-OCRv6 Small',
    recognized:'客户公司收货专用章',status:'匹配',reliable:false}};
  const markup = sealEvidenceMarkup(item);
  assert.match(markup,/pill success">匹配/);
  assert.doesNotMatch(markup,/匹配待确认|需人工确认|需人工复核/);
});
const workbench = require('../static/modules/core/workbench.mjs').ReceiptWorkbench;

const item = () => ({id: 1, fields: {'要求到货': '2025-03-31', '签章要求': '上海客户收货章'},
  date_check: {actual: '2025-03-31', status: '匹配', reliable: true},
  seal_check: {recognized: '上海客户收货章', status: '匹配', reliable: true}});
const draft = () => ({requiredDate: '2025-03-31', actualDate: '2025-03-31', dateConfirmed: false,
  sealText: '上海客户收货章', sealRequirement: '上海客户收货章', sealConfirmed: null});

test('reliable machine matches remain ready without requiring repeat human confirmation', () => {
  assert.equal(reviewReadiness(item(), draft()).ready, true);
  const untrusted = item(); untrusted.date_check.reliable = false; untrusted.seal_check.reliable = false;
  assert.equal(reviewReadiness(untrusted, draft()).ready, false);
  assert.equal(reviewReadiness(untrusted, {...draft(), dateConfirmed: true, sealConfirmed: true}).ready, true);
});
test('excluding a date or seal from pass criteria preserves the mismatch badge without blocking confirmation', () => {
  for (const key of ['date', 'seal']) {
    const record = item(), values = draft();
    record.recognition_config = {acceptance: {[`${key}_match_mode`]: 'none'}};
    record[`${key}_check`].status = '不匹配';
    if (key === 'date') { record.date_check.actual = '2025-03-30'; values.actualDate = '2025-03-30'; }
    const readiness = reviewReadiness(record, values);
    assert.equal(readiness.ready, true);
    assert.equal(readiness[`${key}Status`], '不匹配');
    assert.equal(readiness.issues.length, 0);
    record.recognition_config.acceptance[`${key}_match_mode`] = 'any';
    assert.equal(reviewReadiness(record, values).ready, false);
  }
});

test('date evidence keeps provider provenance together with accepted and rejected date evidence', () => {
  const evidence = dateAuditText({date_check: {backend: '单证通', actual: '2025-02-10',
    rejected_candidates: [{value: '2025-02-01', reason: '日期冲突'}],
    business_time_overridden_candidates: [{value: '2025-02-09', reason: '跨模型一致'}]}});
  assert.match(evidence, /来源：单证通 · 2025-02-10/);
  assert.match(evidence, /已拒绝 2025-02-01：日期冲突/);
  assert.match(evidence, /已由跨模型共识覆盖 2025-02-09：跨模型一致/);
});

test('date evidence includes an additional Danzhengtong result and avoids duplicating the selected provider', () => {
  const provider = {actual: '2025-02-10', source: '单证通', status: '匹配'};
  const record = {date_check: {actual: '2025-02-09', source: 'Paddle', status: '不匹配'},
    recognition_variants: {date: [{method: 'danzhengtong', details: {date_check: provider}}]}};
  assert.match(dateAuditText(record), /单证通：2025-02-10 · 匹配/);
  record.date_check = provider;
  assert.equal(dateAuditText(record), '来源：单证通 · 2025-02-10');
  record.recognition_variants.date[0].error = '接口失败';
  assert.match(dateAuditText(record), /单证通：2025-02-10 · 识别失败/);
});

test('selecting the nearer Danzhengtong date preserves the other methods original dates and provenance', () => {
  const local = {actual:'2025-02-02', source:'日期区域识别', backend:'本地 PaddleOCR PP-OCRv6 Small',
    status:'不匹配', confidence:.68};
  const remote = {actual:'2025-02-21', source:'单证通', backend:'单证通', status:'不匹配'};
  const record = {date_check:remote, fields:{'要求到货':'2025-02-22'}, recognition_variants:{date:[
    {method:'paddle_v6', details:{date_check:local}},
    {method:'danzhengtong', details:{date_check:remote}},
  ]}};
  const before = JSON.stringify(record);
  const evidence = dateAuditText(record);
  assert.match(evidence,/来源：单证通 · 2025-02-21/);
  assert.match(evidence,/本地 PaddleOCR PP-OCRv6 Small：2025-02-02 · 不匹配 · 置信度 68%/);
  assert.equal((evidence.match(/2025-02-21/g)||[]).length,1);
  assert.equal(JSON.stringify(record),before);
  const readiness = reviewReadiness(record,{...draft(),requiredDate:'2025-02-22',actualDate:'2025-02-21'});
  assert.equal(readiness.dateReady,false);
  assert.equal(readiness.dateStatus,'不匹配');
});

test('seal evidence shows QingTong and Danzhengtong comparisons independently of the overall result', () => {
  const record = {seal_check: {status: '部分匹配', dual_check: {selected: {
    template: {matched: false, label: '其他公司', similarity: .84},
    ocr: {matched: false, text: '太原市伊服壹电子服务总汇'}
  }}}, recognition_variants: {seal: [{method: 'danzhengtong', details: {
    seal_check: {recognized: '太原市伊加壹电子服务总汇', status: '匹配', reliable: true}
  }}]}};
  const markup = sealEvidenceMarkup(record);
  assert.match(markup, /清瞳 · 印章模板识别<\/span><span class="pill danger">不匹配/);
  assert.match(markup, /清瞳 · 印章文字 OCR<\/span><span class="pill danger">不匹配/);
  assert.match(markup, /单证通 · 印章文字 OCR<\/span><span class="pill success">匹配/);
  assert.match(markup, /太原市伊服壹电子服务总汇/);
  assert.match(markup, /太原市伊加壹电子服务总汇/);
});

test('single-provider seal evidence works without variants and preserves simulated provenance', () => {
  assert.match(sealEvidenceMarkup({seal_check: {backend: '单证通', recognized: '客户公司', status: '匹配'}}),
    /单证通 · 印章文字 OCR/);
  assert.match(sealEvidenceMarkup({seal_check: {recognition_mode: 'danzhengtong', simulated: true,
    recognized: '客户公司', status: '匹配'}}), /单证通（模拟） · 印章文字 OCR/);
  assert.match(sealEvidenceMarkup({seal_check: {backend: '本地 PaddleOCR PP-OCRv6 Small', recognized: '客户公司', status: '匹配', reliable: false}}),
    /本地 PaddleOCR PP-OCRv6 Small · 印章文字 OCR/);
  assert.match(sealEvidenceMarkup({seal_check: {backend: '本地 PaddleOCR PP-OCRv6 Small', recognized: '客户公司', status: '匹配', reliable: false}}),
    /pill warning">匹配待确认/);
});

test('strict exact local seal matches display as matched without auxiliary warning', () => {
  const markup = sealEvidenceMarkup({seal_check: {
    backend: '本地 PaddleOCR PP-OCRv6 Small', recognized: '北京集中维修中心业务章(3)',
    status: '匹配', reliable: true, comparison_policy: 'strict_text',
    region_source: '清瞳印章区域', confidence: .68
  }});
  assert.match(markup, /pill success">匹配/);
  assert.match(markup, /独立对照本单签章要求/);
  assert.doesNotMatch(markup, /匹配待确认|单模型辅助证据/);
});

test('local partial matches display as independent source evidence', () => {
  const markup = sealEvidenceMarkup({seal_check: {
    local_channel: {backend: 'PaddleOCR PP-OCRv6 Small', recognized: '客户收货章',
      status: '部分匹配', reliable: false, comparison_policy: 'strict_text'}
  }});
  assert.match(markup, /部分匹配/);
  assert.match(markup, /独立对照本单签章要求/);
  assert.doesNotMatch(markup, /单模型辅助证据/);
});

test('QingTong evidence remains visible when the selected result comes from Danzhengtong', () => {
  const markup = sealEvidenceMarkup({seal_check: {backend: '单证通', recognized: '客户公司', status: '匹配'},
    recognition_variants: {seal: [{method: 'qingtong', details: {seal_check: {dual_check: {selected: {
      template: {matched: true, label: '客户公司'}, ocr: {matched: true, text: '客户公司'}
    }}}}}]}});
  assert.match(markup, /清瞳 · 印章模板识别/);
  assert.match(markup, /清瞳 · 印章文字 OCR/);
  assert.match(markup, /单证通 · 印章文字 OCR/);
});

test('seal evidence preserves exact, partial and mismatched channel statuses', () => {
  const markup = sealEvidenceMarkup({seal_check: {status: '匹配', message: '任一识别结果完全符合签章要求',
    dual_check: {selected: {
      template: {matched: false, label: '上海客户收货', requirement_match: {status: '部分匹配'}},
      ocr: {matched: false, text: '上海客户错货章', comparison: {status: '不匹配'}}
    }}}, recognition_variants: {seal: [{method: 'danzhengtong', details: {
      seal_check: {recognized: '上海客户收货章', status: '匹配'}
    }}]}});
  assert.match(markup, /清瞳 · 印章模板识别<\/span><span class="pill warning">部分匹配/);
  assert.match(markup, /清瞳 · 印章文字 OCR<\/span><span class="pill danger">不匹配/);
  assert.match(markup, /单证通 · 印章文字 OCR<\/span><span class="pill success">匹配/);
  assert.match(markup, /模板名称独立对照本单签章要求/);
});

test('explicit channel statuses work without detailed comparisons and the summary uses the winning aggregate', () => {
  const markup = sealEvidenceMarkup({seal_check: {backend: '单证通', recognized: '上海客户收货章', status: '匹配',
    message: '单证通印章文字符合签章要求'}, recognition_variants: {seal: [{method: 'qingtong', details: {
      seal_check: {message: '旧清瞳结论：需人工复核', dual_check: {selected: {
        template: {status: '不匹配', label: '其他客户'},
        ocr: {status: '部分匹配', text: '上海客户收货'}
      }}}
    }}]}});
  assert.match(markup, /清瞳 · 印章模板识别<\/span><span class="pill danger">不匹配/);
  assert.match(markup, /清瞳 · 印章文字 OCR<\/span><span class="pill warning">部分匹配/);
  assert.match(markup, /单证通印章文字符合签章要求/);
  assert.doesNotMatch(markup, /旧清瞳结论/);
});

test('empty and failed provider evidence never shows a match, and provider text is escaped', () => {
  const empty = sealEvidenceMarkup({seal_check: {backend: '单证通', recognized: '', status: '匹配'}});
  assert.match(empty, />未识别<\/span>/);
  assert.doesNotMatch(empty, /pill success/);
  const failed = sealEvidenceMarkup({recognition_variants: {seal: [{method: 'danzhengtong', error: 'failed',
    details: {seal_check: {recognized: '<img src=x onerror="alert(1)">', status: '匹配'}}}]}});
  assert.match(failed, />识别失败<\/span>/);
  assert.doesNotMatch(failed, /pill success|<img/);
  assert.match(failed, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
});

test('date mismatch and explicit negative stamp decisions prevent confirmation', () => {
  const result = reviewReadiness(item(), {...draft(), actualDate: '2025-04-01', dateConfirmed: true, sealConfirmed: false});
  assert.equal(result.ready, false);
  assert.equal(result.dateStatus, '不匹配'); assert.equal(result.sealStatus, '不匹配');
  assert.equal(result.issues.length, 2);
  assert.match(result.message, /日期与要求不一致/);
});

test('unchanged partial seal recognition stays partial until edited or explicitly confirmed', () => {
  const record = item();
  record.seal_check = {recognized: '上海客户收货', status: '部分匹配', reliable: false};
  const values = {...draft(), sealText: '上海客户收货'};
  const result = reviewReadiness(record, values);
  assert.equal(result.sealStatus, '部分匹配');
  assert.equal(result.ready, false);
  assert.match(result.message, /印章文字部分匹配/);
  assert.equal(reviewReadiness(record, {...values, sealConfirmed: true}).sealStatus, '匹配');
  assert.equal(reviewReadiness(record, {...values, sealConfirmed: false}).sealStatus, '不匹配');
  assert.equal(reviewReadiness(record, {...values, sealText: '上海客户收货章'}).sealStatus, '待确认');
});

test('changed seal text or requirement cannot reuse the old machine match', () => {
  assert.equal(reviewReadiness(item(), {...draft(), sealText: '另一个客户'}).ready, false);
  assert.equal(reviewReadiness(item(), {...draft(), sealRequirement: '另一个客户'}).ready, false);
  assert.equal(reviewReadiness(item(), {...draft(), sealText: '', sealConfirmed: true}).ready, false);
});

test('date readiness accepts printed formats but rejects impossible calendar dates', () => {
  assert.equal(normalizedReviewDate('2025年3月31日'), '2025-03-31');
  assert.equal(normalizedReviewDate('2025-02-29'), '');
  assert.equal(reviewReadiness(item(), {...draft(), requiredDate: '2025年3月31日', dateConfirmed: true}).ready, true);
});

test('review keyboard shortcuts do not steal ordinary input, composition or unrelated modifier combinations', () => {
  const input = {closest: () => ({})}, body = {closest: () => null};
  const key = (value, overrides = {}) => reviewKeyboardAction({key: value, target: body, ...overrides});
  assert.equal(key('s', {ctrlKey: true, target: input}), 'save');
  assert.equal(key('Enter', {metaKey: true, target: input}), 'pass');
  assert.equal(key('d', {altKey: true}), 'date');
  assert.equal(key('s', {altKey: true}), 'seal');
  assert.equal(key('+'), 'zoom-in');
  for (const value of ['s', 'd', '+', '-']) assert.equal(key(value, {target: input}), '');
  assert.equal(key('d', {target: input, altKey: true}), '');
  assert.equal(key('Enter', {ctrlKey: true, isComposing: true}), '');
  assert.equal(key('s', {metaKey: true, repeat: true}), '');
  assert.equal(key('s', {ctrlKey: true, shiftKey: true}), '');
});

function element() {
  const events = new Map(), classes = new Set(), captures = new Set();
  return {value: '', textContent: '', innerHTML: '', disabled: false, checked: false, dataset: {}, attributes: {},
    style: {setProperty(key, value) { this[key] = value; }},
    classList: {contains: name => classes.has(name), add: name => classes.add(name), remove: name => classes.delete(name),
      toggle: (name, value) => value ? classes.add(name) : classes.delete(name)},
    addEventListener(type, listener) { if (!events.has(type)) events.set(type, []); events.get(type).push(listener); },
    async dispatch(type, overrides = {}) { const event = {target: this, key: '', button: 0, pointerId: 1, preventDefault() { this.prevented = true; }, ...overrides};
      for (const listener of events.get(type) || []) await listener(event); return event; },
    getBoundingClientRect: () => ({left: 0, top: 0, width: 1000, height: 400}),
    setPointerCapture: id => captures.add(id), hasPointerCapture: id => captures.has(id), releasePointerCapture: id => captures.delete(id),
    setAttribute(name, value) { this.attributes[name] = value; },
    scrollLeft: 100, scrollTop: 200, clientWidth: 500, clientHeight: 400,
    scrollTo(left, top) { this.scrollLeft = left; this.scrollTop = top; }, focus() {}, closest: () => null};
}

function imageHarness(storage = new Map()) {
  const nodes = new Map(), $ = selector => { if (!nodes.has(selector)) nodes.set(selector, element()); return nodes.get(selector); };
  const divider = $('[data-review-divider]'); divider.parentElement = element();
  const reviewState = {reviewZoom: 1};
  const environment = {localStorage: {getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value)}};
  const controller = createReviewImage({environment, ui: {$, $$: () => []}, reviewState});
  controller.attach({});
  return {controller, $, reviewState, storage};
}

test('modified wheel zoom keeps the pointer over the same image coordinate; ordinary wheel remains scrolling', async () => {
  const h = imageHarness(), viewport = h.$('[data-image-viewport]'), image = h.$('[data-preview]');
  image.getBoundingClientRect = () => ({left: -100, top: -200});
  const normal = await viewport.dispatch('wheel', {deltaY: 50, clientX: 200, clientY: 100});
  assert.equal(normal.prevented, undefined); assert.equal(h.reviewState.reviewZoom, 1);
  const zoomed = await viewport.dispatch('wheel', {ctrlKey: true, deltaY: -Math.log(2) / .002, clientX: 200, clientY: 100});
  assert.equal(zoomed.prevented, true); assert.equal(h.reviewState.reviewZoom, 2);
  assert.equal(viewport.scrollLeft, 400); assert.equal(viewport.scrollTop, 500);
  h.controller.zoom('fit');
  assert.equal(viewport.scrollLeft, 0); assert.equal(viewport.scrollTop, 0);
  assert.equal(image.style.width, '100%');
});

test('zooming in from a centered image accounts for its changing left margin', () => {
  const h = imageHarness(), viewport = h.$('[data-image-viewport]'), image = h.$('[data-preview]');
  h.reviewState.reviewZoom = .75;
  viewport.scrollTo(0, 0);
  image.getBoundingClientRect = () => ({left: image.style.width === '125%' ? 0 : 62.5, top:0});
  h.controller.zoom(1.25, {x:250,y:0});
  assert.equal(viewport.scrollLeft, 62.5);
  assert.equal(viewport.scrollTop, 0);
});

test('pointer panning ends on cancellation and does not interfere with native touch scrolling', async () => {
  const h = imageHarness(), viewport = h.$('[data-image-viewport]');
  await viewport.dispatch('pointerdown', {clientX: 200, clientY: 200});
  await viewport.dispatch('pointermove', {clientX: 150, clientY: 125});
  assert.equal(viewport.scrollLeft, 150); assert.equal(viewport.scrollTop, 275);
  await viewport.dispatch('pointercancel');
  await viewport.dispatch('pointermove', {clientX: 100, clientY: 50});
  assert.equal(viewport.scrollLeft, 150); assert.equal(viewport.classList.contains('is-dragging'), false);
  const touch = await viewport.dispatch('pointerdown', {pointerType: 'touch', clientX: 150, clientY: 125});
  assert.equal(touch.prevented, undefined);
});

test('divider pointer and keyboard changes persist while enforcing usable panel widths', async () => {
  const h = imageHarness(), divider = h.$('[data-review-divider]');
  await divider.dispatch('pointerdown');
  await divider.dispatch('pointermove', {clientX: 950});
  await divider.dispatch('pointerup');
  assert.equal(divider.attributes['aria-valuenow'], '64');
  const reopened = imageHarness(h.storage), next = reopened.$('[data-review-divider]');
  assert.equal(next.parentElement.style['--review-preview-width'], '64%');
  await next.dispatch('keydown', {key: 'Home'});
  assert.equal(next.attributes['aria-valuenow'], '48');
  await next.dispatch('keydown', {key: 'ArrowLeft'});
  assert.equal(next.attributes['aria-valuenow'], '46');
});

function reviewHarness() {
  const nodes = new Map();
  const $ = selector => { const key = selector.replaceAll('"', ''); if (!nodes.has(key)) nodes.set(key, element()); return nodes.get(key); };
  const reviewState = {current: item(), reviewDeferred: new Set(), reviewEditVersion: 0};
  const form = $('#review-form');
  for (const name of ['actual_date', 'actual_date_confirmed', 'seal_text', 'seal_confirmed_match', 'human_note', 'error_type', 'save_ground_truth', 'truth_seal_should_match']) form[name] = $(`[name=${name}]`);
  $('[name=field:要求到货]').value = '2025-03-31'; $('[name=field:签章要求]').value = '上海客户收货章';
  $('[name=actual_date]').value = '2025-03-31'; $('[name=seal_text]').value = '上海客户收货章';
  const sealChoices = ['same', 'different'].map(choice => { const button = $(`[data-seal-choice=${choice}]`); button.dataset.sealChoice = choice; return button; });
  const controls = [form.actual_date, form.seal_text, $('[data-confirm-pass]'), $('[data-save-pending]')];
  const $$ = selector => selector === '[data-seal-choice]' ? sealChoices : selector === 'button,input,textarea,select' ? controls : [];
  const calls = [], notices = [], deferred = {};
  const controller = createReview({environment: {document: element(), window: {confirm: () => true}},
    ui: {$, $$, toast: message => notices.push(message)}, reviewState, ReceiptWorkbench: workbench,
    api: async (_url, options) => { calls.push(options); return new Promise(resolve => deferred.resolve = resolve); },
    markReviewSaved() {}, continueReview: async () => {}, refreshVisibleResults: async () => {}});
  return {controller, $, reviewState, controls, calls, notices, deferred};
}

test('live readiness and summary resolve immediately after explicit date and stamp choices', async () => {
  const h = reviewHarness(); h.reviewState.current.date_check.reliable = false; h.reviewState.current.seal_check.reliable = false;
  h.controller.setupDateConfirmation(h.reviewState.current, {});
  h.controller.setupSealConfirmation(h.reviewState.current, {});
  h.controller.syncReviewReadiness();
  assert.equal(h.$('[data-confirm-pass]').disabled, true);
  await h.$('[data-date-choice=same]').dispatch('click');
  await h.$('[data-seal-choice=same]').dispatch('click');
  assert.equal(h.$('[data-confirm-pass]').disabled, false);
  assert.match(h.$('[data-review-readiness]').textContent, /可确认通过/);
  assert.match(h.$('[data-status-summary]').innerHTML, /核验信息已齐全/);
  await h.$('[data-seal-change]').dispatch('click');
  assert.equal(h.$('[data-confirm-pass]').disabled, true);
  assert.match(h.$('[data-status-summary]').innerHTML, /印章尚未确认/);
});

test('only differing date digits and the observed stamp number are highlighted in the review', () => {
  const h = reviewHarness(), record = h.reviewState.current;
  record.date_check = {actual: '2025-03-30', actual_display: '2025年3月30日', status: '不匹配'};
  record.fields['签章要求'] = '上海客户收货章①';
  record.seal_check = {recognized: '上海客户收货章（2）', status: '不匹配', comparison_policy: 'strict_text'};
  h.controller.setupDateConfirmation(record, {});
  h.controller.setupSealConfirmation(record, {});
  assert.match(h.$('[data-date-comparison]').innerHTML, /2025-03-3<mark[^>]+>1<\/mark>/u);
  assert.match(h.$('[data-date-result]').innerHTML, /2025年3月3<mark[^>]+>0<\/mark>日/u);
  assert.match(h.$('[data-seal-comparison]').innerHTML, /收货章<mark[^>]+>①<\/mark>/u);
  assert.match(h.$('[data-seal-value]').innerHTML, /收货章（<mark[^>]+>2<\/mark>）/u);
  record.seal_check = {recognized: '上海客户收货章（1）', status: '不匹配', human_confirmed_match: false};
  h.controller.setupSealConfirmation(record, {});
  assert.doesNotMatch(h.$('[data-seal-comparison]').innerHTML, /<mark/u);
});

test('main recognized seal shows the backend winner instead of the retained QingTong OCR text', () => {
  const h = reviewHarness(), expected = h.reviewState.current.seal_check.recognized;
  h.reviewState.current.seal_check.dual_check = {selected: {
    template: {matched: true, label: expected},
    ocr: {matched: false, text: '上海客户收货', comparison: {status: '部分匹配'}}
  }};
  h.$('[name=seal_text]').value = '上海客户收货';
  h.controller.setupSealConfirmation(h.reviewState.current, {});
  h.controller.syncReviewReadiness();
  assert.equal(h.$('[name=seal_text]').value, expected);
  assert.equal(h.$('[data-seal-value]').textContent, expected);
  assert.match(h.$('[data-check-badge=seal]').innerHTML, />匹配<\/span>/);
  assert.equal(h.$('[data-confirm-pass]').disabled, false);
});

function conflictedReceivingStamp() {
  return {original_url: '/files/current-stamp.png', matching_texts: [],
    receiving_form: {managed: true, status: 'conflict', identity_text: '', candidate_text: '北京永乐DC010DCM',
      primary: {purpose_row_index: 1, conflicts: [{row_index: 1, observations: [
        {text: '收费专用章②', confidence: .94},
        {text: '收费专用章', confidence: .91},
        {text: '收货专用章', confidence: .89},
      ]}]}}};
}

function receivingReviewHarness(...stamps) {
  const h = reviewHarness(), record = h.reviewState.current;
  record.fields['签章要求'] = '北京永乐DC010DCM收货专用章②';
  record.seal_check = {recognized: '北京永乐DC010DCM', status: '部分匹配', reliable: false,
    recognition_mode: 'local'};
  record.processing_artifacts = {seals: stamps};
  h.$('[name=field:签章要求]').value = record.fields['签章要求'];
  h.controller.setupSealConfirmation(record, {});
  h.controller.syncReviewReadiness();
  return h;
}

test('a retained number is shown separately without constructing or confirming a complete seal', async () => {
  const stamp = conflictedReceivingStamp(), original = JSON.stringify(stamp);
  const h = receivingReviewHarness(stamp), note = h.$('[data-seal-observed-components]');
  assert.equal(note.classList.contains('hidden'), false);
  assert.match(note.innerHTML, /已识别编号：<strong>②<\/strong>/);
  assert.match(note.innerHTML, /用途文字待核对：收费专用章 \/ 收货专用章/);
  assert.equal(h.$('[name=seal_text]').value, '北京永乐DC010DCM');
  assert.equal(h.$('[name=seal_confirmed_match]').value, '');
  assert.equal(h.$('[data-confirm-pass]').disabled, true);
  assert.equal(JSON.stringify(stamp), original);
  await h.$('[data-seal-change]').dispatch('click');
  h.$('[name=seal_text]').value = '人工修改后的印章';
  await h.$('[name=seal_text]').dispatch('input');
  assert.equal(note.classList.contains('hidden'), true);
});

test('confirmed manual seal choices hide stale number hints without altering the saved observation', async () => {
  const stamp = conflictedReceivingStamp(), h = receivingReviewHarness(stamp);
  await h.$('[data-seal-choice=different]').dispatch('click');
  assert.equal(h.$('[data-seal-observed-components]').classList.contains('hidden'), true);
  assert.equal(stamp.receiving_form.status, 'conflict');
});

test('number details cannot be borrowed from another or ambiguous stamp', () => {
  const other = conflictedReceivingStamp();
  other.receiving_form.candidate_text = '另一个客户';
  assert.equal(receivingReviewHarness(other).$('[data-seal-observed-components]').classList.contains('hidden'), true);
  const sameTitleOtherNumber = conflictedReceivingStamp();
  sameTitleOtherNumber.original_url = '/files/other-stamp.png';
  sameTitleOtherNumber.receiving_form.primary.conflicts[0].observations[0].text = '收费专用章③';
  assert.equal(receivingReviewHarness(conflictedReceivingStamp(), sameTitleOtherNumber)
    .$('[data-seal-observed-components]').classList.contains('hidden'), true);
});

test('submitting disables all controls and blocks duplicate requests until completion', async () => {
  const h = reviewHarness(); h.controller.syncReviewReadiness();
  const pending = h.controller.submitReview('确认通过', '通过');
  assert.equal(h.reviewState.reviewSaving, true);
  assert.equal(h.$('[data-save-state]').textContent, '正在保存…');
  assert(h.controls.every(control => control.disabled));
  await h.controller.submitReview('确认通过', '通过');
  assert.equal(h.calls.length, 1);
  h.deferred.resolve(item()); await pending;
  assert.equal(h.reviewState.reviewSaving, false);
  assert.equal(h.$('[data-save-state]').textContent, '已保存 ✓');
  assert.equal(h.$('[data-confirm-pass]').disabled, false);
});

test('local seal evidence displays the selected comparison instead of other stamps', () => {
  for (const status of ['匹配', '部分匹配', '不匹配']) {
    const markup = sealEvidenceMarkup({recognition_variants: {seal: [{method: 'paddle_v6', details: {
      seal_check: {recognized: '三星售后6183342站', display_text: '其他公司章 | 三星售后6183342站',
        all_recognized: ['其他公司章', '三星售后6183342站'], status, reliable: true}
    }}]}});
    assert.match(markup, /<p>三星售后6183342站<\/p>/);
    assert.doesNotMatch(markup, /其他公司章/);
    assert.ok(markup.includes(`>${status}</span>`));
  }
});

test('seal evidence keeps provider order independent of match status', () => {
  const record = {sample_center: true, seal_check: {message: '保留当前结论', dual_check: {selected: {
    template: {label: '北京永乐DC010DCM收货专用章2', requirement_match: {status: '不匹配'}},
    ocr: {text: '北京永乐DC010DCM收费专用章', comparison: {status: '不匹配'}},
  }}}, recognition_variants: {seal: [
    {method: 'danzhengtong', details: {seal_check: {recognized: '北京永乐DC010DCM收货专用章②', status: '匹配'}}},
    {method: 'paddle_v6', details: {seal_check: {recognized: '北京永乐DC010DCM', status: '部分匹配', reliable: false}}},
  ]}};
  const before = JSON.stringify(record);
  const markup = sealEvidenceMarkup(record);
  assert.deepEqual([...markup.matchAll(/<div><span>([^<]+)<\/span>/g)].map(match => match[1]), [
    '清瞳 · 印章模板识别', '清瞳 · 印章文字 OCR',
    '单证通 · 印章文字 OCR', '本地 PaddleOCR PP-OCRv6 Small · 印章文字 OCR',
  ]);
  assert.match(markup, /<p>保留当前结论<\/p>$/);
  assert.equal(JSON.stringify(record), before);
});

test('failed and unrun seal channels keep provider order without relabeling stale text', () => {
  const markup = sealEvidenceMarkup({sample_center: true, recognition_variants: {seal: [
    {method: 'danzhengtong', error: '调用失败', details: {seal_check: {recognized: '旧文字', status: '匹配'}}},
    {method: 'paddle_seal', details: {seal_check: {recognized: '旧文字', status: '未执行'}}},
    {method: 'paddle_v6', details: {seal_check: {recognized: '其他公司章', status: '不匹配'}}},
  ]}});
  assert.deepEqual([...markup.matchAll(/<div><span>([^<]+)<\/span>/g)].map(match => match[1]), [
    '单证通 · 印章文字 OCR', '本地 PaddleOCR 印章专用检测模型 · 印章文字 OCR',
    '本地 PaddleOCR PP-OCRv6 Small · 印章文字 OCR',
  ]);
  assert.match(markup, />识别失败<\/span>/);
  assert.match(markup, />未执行<\/span>/);
  assert.doesNotMatch(markup, />部分匹配<\/span>|>匹配<\/span>/);
});
