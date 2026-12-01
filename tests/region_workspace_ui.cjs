const test = require('node:test');
const assert = require('node:assert/strict');
const {dateWorkspaceModel, requirementWorkspaceModel, renderRegionWorkspace, bindRegionWorkspace} = require('../static/modules/review/region_workspace.mjs');
const {createSealPreview} = require('../static/modules/review/seal_preview.mjs');
const {reviewEvidencePage, reviewPageSources, savedPageComparison, recordedPageComparison} = require('../static/modules/review/page_location.mjs');
const {reviewPageRegions} = require('../static/modules/review/page_regions.mjs');

test('date summary uses the saved decision, never promotes a preprocessing read to a confirmed result', () => {
  const record = {fields: {'要求到货': '2026-02-25'}, date_check: {actual: '', status: '未识别'}, processing_artifacts: {date: [{
    variant: '日期区域', date_line_original_url: '/files/original.jpg', date_line_color_clean_url: '/files/color.png',
    date_line_positioned_frame_clean_url: '/files/frame.png',
    date_line_ocr_variants: [{preprocessing: '日期行去印章色', ocr_texts: ['2026年2月25日']}],
    date_line_display_ocr_variants: [{preprocessing: '日期行去外框', ocr_texts: ['2026年2月26日']}],
  }]}};
  const before = structuredClone(record), model = dateWorkspaceModel(record);
  assert.equal(model.result, ''); assert.equal(model.status, '未识别');
  assert.deepEqual(model.steps.map(step => step.text), ['', '2026年2月25日', '2026年2月26日']);
  const html = renderRegionWorkspace(model);
  assert.match(html, /未识别到完整日期/); assert.match(html, /2026年2月26日/);
  assert.doesNotMatch(html, /<img|<details[^>]+ open/);
  assert.deepEqual(record, before);
});

test('date prefers the current region but retains legacy reads and does not infer a match from equal dates', () => {
  const model = dateWorkspaceModel({date_check: {actual: '2026-02-25', required: '2026-02-25', status: '匹配', reliable: false},
    processing_artifacts: {date: [{variant: '紧凑区域', original_url: '/files/old.png', ocr_variants: [{ocr_texts: ['旧读数']}]},
      {variant: '日期区域', original_url: '/files/current.png'}]}});
  assert.equal(model.original, '/files/current.png'); assert.equal(model.status, '匹配待确认');
  assert.match(renderRegionWorkspace(model), /旧读数/);
  assert.equal(dateWorkspaceModel({processing_artifacts: {date: [{original_url:'/files/legacy.png'}]}}).original, '/files/legacy.png');
});

test('legacy date crops can be opened from their saved full-page decision rows', () => {
  const record = {stored_name:'receipt.jpg', processing_artifacts:{date:[{date_line_original_url:'/files/line.png',
    decision_rows:[{x:.75,y:.5,width:.0625,height:.03125}, {x:.8125,y:.5,width:.0625,height:.03125}]}]}};
  const region = reviewPageRegions(record).find(item => item.group === 'date');
  assert.deepEqual(region.box, [.75,.5,.125,.03125]);
  assert.equal(region.detail.original, '/files/line.png');
  assert.equal(region.detail.pageUrl, '/files/uploads/receipt.jpg');
});

test('requirement keeps edited text separate from raw OCR, wraps full text and uses only valid saved page coordinates', () => {
  const model = requirementWorkspaceModel({preview_url: '/files/page.jpg', fields: {'签章要求': '客户收货章②'},
    processing_artifacts: {signature_requirement: [{original_url: '/files/original.png', color_clean_url: '/files/clean.png',
      ocr_text: '签章要求:客户收货章2<script>', ocr_scope: 'clean_page', crop_box: [20,400,980,450], page_size: [1000,1500]}]}});
  assert.equal(model.result, '客户收货章②');
  assert.deepEqual(model.location, [.02, 400/1500, .96, 50/1500]);
  const html = renderRegionWorkspace(model);
  assert.match(html, /整页识别结果/); assert.match(html, /查看原图位置/);
  assert.match(html, /&lt;script&gt;/); assert.doesNotMatch(html, /<script>|<img|二次识别/);
  assert.equal(requirementWorkspaceModel({preview_url: '/files/page.jpg', processing_artifacts: {signature_requirement: [{crop_box: [0,0,1500,50], page_size:[1000,1500]}]}}).pageUrl, '');
});

test('missing images retain the result and raw readings without offering unavailable location links', () => {
  const html = renderRegionWorkspace(requirementWorkspaceModel({fields:{'签章要求':'实际签章要求'}}));
  assert.match(html, /实际签章要求/); assert.match(html, /未保存区域处理图片/);
  assert.doesNotMatch(html, /data-region-evidence-url|data-region-location/);
});

test('region image and page-location actions use separate sources without mutating the result', () => {
  const actions = [], callbacks = {};
  const image = {dataset:{regionEvidenceUrl:'/files/processed.png',regionEvidenceLabel:'去外框'}, setAttribute() {}, addEventListener: (key, fn) => callbacks.image = fn};
  const root = {querySelectorAll: () => [image], querySelector: () => ({addEventListener: (key, fn) => callbacks.location = fn})};
  const model = {group:'requirement',label:'签章要求',original:'/files/original.png',processed:'/files/processed.png',pageUrl:'/files/page.jpg',location:[.1,.5,.8,.03]};
  const show = bindRegionWorkspace(root, model, detail => actions.push(detail));
  show(); callbacks.image(); callbacks.location();
  assert.deepEqual(actions.map(action => action.url), ['/files/original.png', '/files/processed.png', '/files/page.jpg']);
  assert(actions.every(action => action.pageUrl === model.pageUrl && action.location === model.location));
});

test('date localization uses the physical footer and keeps only same-frame comparisons', () => {
  const record = {stored_name: 'cover.jpg', page_group: {footer_result_id: 91},
    review_evidence_page: {stored_name: 'footer.jpg', page_number: 2, preview_date_box: [.2, .5, .2, .1]},
    processing_artifacts: {date: [{variant: '日期区域', original_url: '/files/region.png',
      date_line_original_url: '/files/line.jpg', date_line_color_clean_url: '/files/line-clean.png',
      page_box: [.2, .5, .3, .3], date_line_page_box: [.24, .58, .22, .065]}]}};
  const model = dateWorkspaceModel(record);
  assert.equal(model.pageUrl, '/files/uploads/footer.jpg');
  assert.equal(model.pageLabel, '第 2 页原图');
  assert.deepEqual(model.location, [.24, .58, .22, .065]);
  assert.deepEqual(model.comparison, ['/files/line.jpg', '/files/line-clean.png']);
  delete record.processing_artifacts.date[0].date_line_color_clean_url;
  record.processing_artifacts.date[0].color_clean_url = '/files/region-clean.png';
  assert.deepEqual(dateWorkspaceModel(record).comparison, []);
  delete record.review_evidence_page;
  assert.equal(dateWorkspaceModel(record).pageUrl, '');
  assert.deepEqual(dateWorkspaceModel({preview_url: '/files/page.jpg', preview_date_box: [.2, .7, .3, .1]}).location, [.2, .7, .3, .1]);
});

test('the full page with the boxes and comparison belongs to the physical signing page', () => {
  const record = {id:4, stored_name:'cover.jpg', page_group:{footer_result_id:9},
    signature_footer:{anchor:{text:'签章要求：旧首页内容', x:.1,y:.4,width:.5,height:.04}},
    review_evidence_page:{stored_name:'footer.jpg', page_number:2,
      signature_footer:{anchor:{text:'签章要求：收货专用章', x:.1,y:.5,width:.5,height:.04}},
      danzhengtong:{input_kind:'full_page', input_url:'/files/artifacts/footer/clean.png'}}};
  assert.deepEqual(reviewPageSources(record, []).map(({group,url}) => [group,url]),
    [['page','/files/uploads/footer.jpg'], ['cover','/files/uploads/cover.jpg']]);
  const page = reviewEvidencePage(record);
  assert.equal(savedPageComparison(page).url, '/files/artifacts/footer/clean.png');
  assert.equal(page.recordId, 9);
  assert.deepEqual(reviewPageRegions(record).map(({group,box}) => [group,box]), [['requirement',[.1,.5,.5,.04]]]);
  delete record.review_evidence_page.signature_footer;
  assert.equal(requirementWorkspaceModel(record).location, null);
});

test('historic comparisons use the recorded upload and honor the requested scene', () => {
  const page = {recordId:12};
  const directory = `/files/samples/artifacts/page-job-v1-red-only-${'a'.repeat(64)}/`;
  const full = {method:'danzhengtong', request_scope:'page', action:'整页单证识别', image_url:'/files/artifacts/run/actual.png'};
  const signing = {method:'danzhengtong', request_scope:'page', action:'签收区日期识别', image_url:`${directory}signing-area-100.png`};
  const base = {result_id:12, status:'succeeded'};
  assert.equal(recordedPageComparison(page, {...base, calls:[signing, full]}).url, full.image_url);
  assert.equal(recordedPageComparison(page, {...base, calls:[signing]}).url, signing.image_url);
  assert.equal(recordedPageComparison(page, {...base, calls:[signing]}).footerTop, 100);
  assert.equal(recordedPageComparison(page, {...base, calls:[full,signing]}).cropped, true);
  assert.equal(recordedPageComparison({recordId:12, upload:{input_kind:'signing_area'}},
    {...base, calls:[signing,full]}).url, signing.image_url);
  assert.equal(recordedPageComparison(page, {...base, result_id:13, calls:[full]}), null);
  assert.equal(recordedPageComparison(page, {...base, calls:[{...full, request_scope:'seal'}]}), null);
  assert.equal(recordedPageComparison(page, {...base, calls:[{...signing, image_url:''}]}), null);
  const upload = {input_kind:'signing_area', input_url:signing.image_url, input_layout:{width:100}, preprocessed_page_url:'/files/clean.png'};
  assert.equal(savedPageComparison({upload}).layout, upload.input_layout);
  assert.equal(savedPageComparison({upload:{...upload,input_url:''}}), null);
});

test('the toolbar keeps position only for aligned crops and locates their true source page', () => {
  const displayed = [], controls = new Map();
  const toolbar = {set innerHTML(markup) {
    this.markup = markup;
    controls.clear();
    for (const [, mode] of markup.matchAll(/data-seal-preview-mode="([^"]+)"/gu)) {
      controls.set(mode, {dataset: {sealPreviewMode: mode}, setAttribute() {}, addEventListener(_, callback) { this.click = callback; }});
    }
  }, querySelectorAll: () => [...controls.values()], querySelector: () => ({}), remove() {}};
  const content = {querySelectorAll: () => []};
  const preview = createSealPreview({environment: {document: {createElement: () => toolbar}},
    ui: {$: selector => selector === '#review-content' ? content : {before() {}}},
    showSource: (source, options) => displayed.push({source, options})});
  const detail = {label: '印章 2', original: '/files/crop.jpg', processed: '/files/rotated.png',
    url: '/files/crop.jpg', comparison: ['/files/crop.jpg', '/files/color.png'],
    pageUrl: '/files/receipt.jpg', location: [.15, .7, .2, .1]};
  preview.show(detail);
  assert.deepEqual([...controls.keys()], ['page', 'processed', 'aligned']);
  assert.match(toolbar.markup, /data-seal-preview-mode="page"[^>]*>原图定位<\/button>/u);
  controls.get('aligned').click(); preview.show(detail); controls.get('processed').click(); controls.get('page').click();
  assert.deepEqual(displayed.map(entry => entry.options.preserveView), [false, true, true, false, false]);
  assert.deepEqual(displayed.map(entry => entry.source.location), [null, null, null, null, [.15, .7, .2, .1]]);
  assert.equal(displayed.at(-1).source.group, 'page');
  assert.equal(displayed.at(-1).source.url, '/files/receipt.jpg');

  preview.show({...detail, location: null});
  assert.deepEqual([...controls.keys()], ['original', 'processed', 'aligned']);
  preview.show({...detail, remote: true, original: '/files/upload.png', originalLabel: '上传的增强图',
    comparison: ['/files/crop.jpg', '/files/upload.png']});
  assert.deepEqual([...controls.keys()], ['page', 'original', 'processed']);
});
