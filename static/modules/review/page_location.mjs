export const sealImageUrl = value => typeof value === 'string' && value.startsWith('/files/')
  && !/[\\\u0000-\u001f]/u.test(value) && !value.split(/[/?#]/u).includes('..') ? value : '';

export function normalizedPageBox(value) {
  const box = Array.isArray(value) ? value : [value?.x, value?.y, value?.width, value?.height];
  const [x, y, width, height] = box;
  if (box.length !== 4 || ![x, y, width, height].every(Number.isFinite)) return null;
  const right = x + width, bottom = y + height;
  if (x < 0 || y < 0 || x >= 1 || y >= 1 || width <= 0 || height <= 0 || right > 1.000001 || bottom > 1.000001) return null;
  return [x, y, right > 1 ? 1 - x : width, bottom > 1 ? 1 - y : height];
}

export function reviewEvidencePage(record, footer = Boolean(record.page_group?.footer_result_id)) {
  const source = (footer ? record.review_evidence_page : record) || {};
  const stored = record.sample_center && source.filename
    ? `/files/samples/original/${source.filename.split('/').map(encodeURIComponent).join('/')}`
    : source.stored_name ? `/files/uploads/${encodeURIComponent(source.stored_name)}` : '';
  const originalUrl = sealImageUrl(source.original_url) || sealImageUrl(stored);
  const previewUrl = sealImageUrl(source.preview_url);
  return {
    url: originalUrl || previewUrl, previewUrl, recordId: footer ? record.page_group?.footer_result_id : record.id,
    label: footer && source.page_number ? `第 ${source.page_number} 页原图` : '整页定位',
    dateBox: normalizedPageBox(source.preview_date_box),
    upload: source.danzhengtong,
  };
}

export function reviewPageSources(record, sources) {
  const footer = reviewEvidencePage(record), cover = reviewEvidencePage(record, false);
  const page = (group, {url, previewUrl}, label) => ({group, url, label, fallbackUrl: url !== previewUrl ? previewUrl : ''});
  if (!footer.url && !cover.url) return sources;
  const primary = footer.url ? footer : cover;
  const result = [page('page', primary, record.review_evidence_page?.page_number && footer.url ? footer.label : '整页回单')];
  if (cover.url && cover.url !== primary.url) result.push(page('cover', cover, '回单首页'));
  return [...result, ...sources.filter(source => source.group !== 'page')];
}

function comparisonImage(url, kind, layout) {
  url = sealImageUrl(url);
  if (!url) return null;
  const cropped = kind === 'signing_area';
  const footer = cropped ? /\/signing-area-(\d+)\.png(?:[?#].*)?$/u.exec(url) : null;
  return {url, label: cropped ? '单证通签收区上传图' : '单证通整页上传图',
    cropped, layout, footerTop: footer ? Number(footer[1]) : null};
}

export function savedPageComparison(page) {
  const upload = page.upload;
  return ['full_page', 'signing_area'].includes(upload?.input_kind)
    ? comparisonImage(upload.input_url, upload.input_kind, upload.input_layout) : null;
}

export function recordedPageComparison(page, calls) {
  if (!page.recordId || Number(calls?.result_id) !== Number(page.recordId)
    || !['succeeded', 'completed'].includes(calls?.status)) return null;
  const entries = Array.isArray(calls.calls) ? calls.calls : [];
  const kindByAction = {'整页单证识别': 'full_page', '签收区日期识别': 'signing_area'};
  const requestedKind = page.upload?.input_kind;
  const call = entries.findLast(entry => entry?.method === 'danzhengtong' && entry.request_scope !== 'seal'
    && entry.recognition_invoked !== false && Object.hasOwn(kindByAction, entry.action)
    && (!requestedKind || kindByAction[entry.action] === requestedKind) && sealImageUrl(entry.image_url));
  return call ? comparisonImage(call.image_url, kindByAction[call.action], call.input_layout) : null;
}
