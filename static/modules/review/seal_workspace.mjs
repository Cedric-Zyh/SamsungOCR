import {escapeHtml} from '../core/ui.mjs';
import {receivingObservedComponents} from './receiving_components.mjs';
import {sealImageUrl} from './page_location.mjs';
import {savedSealText, savedSealComponents, sealProcessingSteps,
  isDanzhengtongSealArtifact, danzhengtongProcessedUrl, rgbSealPreview} from './seal_component_fields.mjs';

const objects = value => Array.isArray(value) ? value.filter(row => row && typeof row === 'object') : [];
const strings = value => Array.isArray(value) ? value.filter(text => typeof text === 'string') : [];
const compact = value => String(value || '').replace(/\s+/gu, '');
export {sealImageUrl};
const purposePattern = /^(.*?)(收[^①-⑳()（）\d０-９]{1,4}专用章)([①-⑳]|\([0-9０-９]{1,3}\)|（[0-9０-９]{1,3}）|[0-9０-９]{1,3})?$/u;

export function mergeSealArtifacts(items) {
  const merged = [], byStamp = new Map();
  for (const item of items || []) {
    const key = `${isDanzhengtongSealArtifact(item) ? 'danzhengtong' : 'local'}|${item.index ?? ''}|${item.color ?? ''}`;
    const current = byStamp.get(key);
    if (!current) {
      const copy = {...item};
      byStamp.set(key, copy);
      merged.push(copy);
      continue;
    }
    for (const [name, value] of Object.entries(item)) {
      if ((current[name] == null || current[name] === '') && value) current[name] = value;
    }
    if (current.shape !== '椭圆' && item.shape === '椭圆') current.shape = '椭圆';
  }
  return merged;
}

export function preferredSealIndex(record, items) {
  if (!items?.length) return -1;
  const imageKey = value => sealImageUrl(value).split(/[?#]/u)[0];
  const imageFields = ['original_url', 'color_isolated_oriented_url', 'color_isolated_url', 'returned_image_url', 'input_url'];
  const available = item => item.role !== '发货单位章' && imageFields.some(key => sealImageUrl(item[key]));
  const locate = candidate => {
    const original = imageKey(candidate?.original_url), image = imageKey(candidate?.image_url);
    const exact = original ? items.findIndex(item => available(item) && imageKey(item.original_url) === original) : -1;
    return exact >= 0 ? exact : image ? items.findIndex(item => available(item)
      && imageFields.some(key => imageKey(item[key]) === image)) : -1;
  };
  const standard = record?.seal_standard_check || {};
  const candidates = objects(standard.candidates);
  const selected = candidates.find(candidate => candidate.id === standard.selected_id);
  const chosen = locate(selected);
  if (chosen >= 0) return chosen;

  // Saved comparisons own the ranking; preview selection never creates a new verdict.
  const statusRank = candidate => ({'匹配': 3, '部分匹配': 2, '不匹配': 1}[candidate.text_status] || 0);
  const score = candidate => typeof candidate.score === 'number' && Number.isFinite(candidate.score) ? candidate.score : 0;
  const ranked = [...candidates].sort((a, b) => Number(b.matched === true) - Number(a.matched === true)
    || statusRank(b) - statusRank(a) || score(b) - score(a));
  for (const candidate of ranked) {
    const index = locate(candidate);
    if (index >= 0) return index;
  }

  const normalize = value => compact(value).replace(/[（）()|｜]/gu, '');
  const check = record?.seal_check || {};
  const recognized = normalize(check.recognized || check.display_text);
  if (recognized) {
    const index = items.findIndex(item => available(item) && [savedSealText(item),
      ...strings(item.matching_texts), item.receiving_form?.identity_text, item.receiving_form?.candidate_text]
      .some(text => normalize(text) === recognized));
    if (index >= 0) return index;
  }
  const remote = check.dual_check?.selected;
  if (Number.isInteger(remote?.index)) {
    const index = items.findIndex(item => available(item) && item.source === '清瞳印章区域'
      && item.api_index === remote.index);
    if (index >= 0) return index;
  }
  const first = items.findIndex(available);
  return first >= 0 ? first : 0;
}

export function sealWorkspaceLabel(item, index) {
  return isDanzhengtongSealArtifact(item) ? `单证通${item.fallback_upload ? '' : ` · 印章 ${(item.index ?? index) + 1}`}`
    : `印章 ${index + 1}`;
}

export function sealWorkspaceModel(item) {
  const page = item.pageLocation || {};
  if (isDanzhengtongSealArtifact(item)) {
    const original = [item.input_url, item.color_isolated_url, item.original_url].map(sealImageUrl).find(Boolean) || '';
    const processed = sealImageUrl(danzhengtongProcessedUrl(item));
    const crop = !item.fallback_upload && sealImageUrl(item.original_url);
    const resultText = savedSealText(item);
    const fields = [
      {label: '印章颜色', value: item.provider_color || '', url: processed},
      {label: '印章类型', value: item.provider_seal_type || '', url: processed},
    ].filter(field => field.value);
    const missing = item.returned_image_status === 'missing';
    const originalLabel = item.input_label || (item.input_url || item.color_isolated_url ? '上传的增强图' : '印章原始区域');
    const imageMessage = item.returned_image_status === 'disabled' ? '已关闭单证通旋正图下载'
      : item.returned_image_status === 'pending' ? '单证通旋正图正在后台下载'
        : missing ? '单证通未返回旋正图' : '单证通旋正图未能取回';
    return {...page, adopted: false, managed: false, remote: true, selected: '', text: resultText,
      emptyText: '单证通尚未返回印章文字', status: ['匹配', '部分匹配', '不匹配', '未识别', '识别失败', '未运行', '测试中'].includes(item.provider_status)
        ? item.provider_status : resultText ? '单证通返回' : '未返回文字',
      original, processed, preferred: processed || original,
      comparison: item.alignedComparison !== false && crop && original && crop !== original ? [crop, original] : [], comparisonLabel: '印章原图',
      originalLabel, processedLabel: '单证通旋正图', preferredLabel: processed ? '单证通旋正图' : originalLabel,
      fields, formFields: [], otherCandidate: '',
      warning: processed ? '' : item.fallback_upload && original
        ? '未保存单证通处理图，当前展示上传图。' : `${imageMessage}，可查看上传图核对。`,
    };
  }
  const form = item.receiving_form || {}, primary = form.primary || {};
  const adopted = form.managed === true && form.status === 'adopted' && typeof form.identity_text === 'string' && Boolean(form.identity_text);
  const selected = adopted ? form.identity_text : '';
  const parts = selected.match(purposePattern);
  const observed = receivingObservedComponents(item);
  const inputs = objects(item.inputs), rows = objects(primary.identity_rows);
  const purposeIndex = Number.isInteger(primary.purpose_row_index) ? primary.purpose_row_index : null;
  const titleIndex = [...rows, ...objects(primary.conflicts)].find(row => row.row_index !== purposeIndex)?.row_index
    ?? inputs.find(input => input.channel === 'receiving_primary' && input.rectangle_row_index !== purposeIndex
      && !objects(primary.form_rows).some(row => row.row_index === input.rectangle_row_index))?.rectangle_row_index;
  const original = sealImageUrl(item.original_url);
  const aligned = sealImageUrl(item.color_isolated_url);
  const processed = sealImageUrl(item.color_isolated_oriented_url) || aligned;
  const recovered = item.round_ring_recovery?.status === 'adopted';
  const recoveredImage = recovered ? sealImageUrl(rgbSealPreview(item.unwrapped_url)) : '';
  const rowImage = index => {
    if (!Number.isInteger(index) || index < 0) return '';
    const channelOrder = form.selected_source === 'verified_grid_recovery'
      ? ['receiving_grid', 'receiving_primary', 'receiving_detection', 'body']
      : ['receiving_primary', 'receiving_detection', 'body', 'receiving_grid'];
    for (const channel of channelOrder) {
      const input = inputs.find(input => input.channel === channel
        && (input.rectangle_row_index ?? input.row_index) === index
        && (channel !== 'receiving_grid' || (input.receiving_direction ?? input.direction) === 0)
        && sealImageUrl(input.image_url));
      if (input) return input.image_url;
    }
    return sealImageUrl(rows.find(row => row.row_index === index)?.image_url)
      || sealImageUrl(item.rectangular_row_urls?.[index]);
  };
  const numberImage = objects(item.receiving_number?.inputs).find(input => sealImageUrl(input.image_url))?.image_url;
  const titleConflicts = !adopted ? objects(primary.conflicts).filter(row => row.row_index === titleIndex)
    .flatMap(row => [...objects(row.observations), ...objects(row.pairs).flatMap(pair => [pair.a, pair.b])])
    .map(row => row?.text).filter(Boolean) : [];
  let fields = form.managed ? [
    {label: '仓库与代码', value: parts?.[1]?.trim() || '', url: rowImage(titleIndex),
      conflict: [...new Set(titleConflicts)].join(' / ')},
    {label: '印章用途', value: parts?.[2] || '', url: rowImage(purposeIndex),
      conflict: observed?.purposeConflict ? observed.purposeTexts.join(' / ') : ''},
    {label: '印章编号', value: parts?.[3] || observed?.numbers?.join(' / ') || '',
      observed: !parts?.[3] && Boolean(observed?.numbers?.length),
      conflict: observed?.numberStatus === 'conflict' ? observed.numbers.join(' / ') : '',
      url: sealImageUrl(numberImage) || rowImage(purposeIndex)},
  ] : [];
  let formFields = objects(form.field_rows?.length ? form.field_rows : primary.form_rows).map(row => {
    const values = [row.text, ...objects(row.variants).map(value => value.text)].filter(Boolean);
    const label = values.some(value => /^\s*(?:收货人|接收人|签收人)/u.test(value)) ? '收货人'
      : values.some(value => /^\s*日期/u.test(value)) ? '日期' : `填写栏 ${Number(row.row_index) + 1}`;
    return {label, value: row.text || '未读到文字', url: sealImageUrl(row.image_url) || rowImage(row.row_index)};
  });
  const candidate = compact(form.candidate_text), identity = compact(selected);
  // An older reading missing only an already adopted number is audit data, not a new conflict.
  const omittedNumber = parts?.[3] && candidate === compact(parts[1] + parts[2]);
  const otherCandidate = candidate && candidate !== identity && !omittedNumber ? form.candidate_text : '';
  if (!form.managed) ({fields, formFields} = savedSealComponents(item));
  const resultText = selected || (form.managed ? '' : savedSealText(item));
  return {...page, adopted: adopted || recovered, managed: form.managed === true, selected,
    text: resultText,
    emptyText: form.managed ? '尚无可采用的完整结果' : fields.length ? '已保存分项读数，请查看下方内容' : '这条记录未保存识别文字',
    status: recovered ? '校准结果已采用' : adopted ? '已采用' : form.managed ? '待核对' : resultText ? '识别文字' : fields.length ? '分项结果' : '无文字记录',
    original, processed, preferred: recoveredImage || processed || original,
    comparison: item.alignedComparison !== false && original && aligned ? [original, aligned] : [], comparisonLabel: '同位置增强图',
    preferredLabel: recoveredImage ? '校准后的环形文字展开' : processed ? '处理后' : '印章原图',
    fields, formFields, otherCandidate,
    warning: form.managed && !adopted ? (form.status === 'conflict'
      ? '识别结果存在分歧，请查看对应图片与识别过程。' : '尚未形成完整的印章文字，请查看原图。') : '',
  };
}

export function renderSealWorkspace(item, {audit = ''} = {}) {
  const model = sealWorkspaceModel(item);
  const button = (label, url, text = '查看依据') => sealImageUrl(url)
    ? `<button type="button" class="text-button" data-seal-evidence-url="${escapeHtml(url)}" data-seal-evidence-label="${escapeHtml(label)}" aria-label="查看${escapeHtml(label)}的图片依据">${text}<span aria-hidden="true"> ›</span></button>`
    : '<small class="seal-evidence-missing">未保存图片</small>';
  const row = field => `<div class="seal-result-field${field.conflict ? ' has-conflict' : ''}"><span>${escapeHtml(field.label)}</span><div><strong>${escapeHtml(field.conflict || field.value || '未识别')}</strong>${field.conflict ? '<small>读数有分歧</small>' : field.observed ? '<small>已读出，尚未并入结果</small>' : field.note ? `<small>${escapeHtml(field.note)}</small>` : ''}</div>${button(field.label, field.url)}</div>`;
  const formFields = model.formFields.length ? `<details class="seal-filled-fields"><summary>收货人、日期<span>填写内容</span></summary><p>填写内容不参与印章身份匹配，下方保留实际读数。</p>${model.formFields.map(row).join('')}</details>` : '';
  const steps = sealProcessingSteps(item).filter(step => sealImageUrl(step.url));
  const process = `<details class="seal-recognition-process"><summary>识别过程<span>处理图片与全部读数</span></summary>
    ${steps.length ? `<div class="seal-processing-steps">${steps.map((step, i) => `<div><span>${i + 1}</span><strong>${escapeHtml(step.label)}</strong>${button(step.label, step.url, '查看图片')}</div>`).join('')}</div>` : '<p>这条记录未保存独立的处理步骤图片。</p>'}
    <details class="seal-raw-record"><summary>完整识别记录<span>原始读数、候选与处理说明</span></summary>${audit}</details></details>`;
  return `<section class="seal-workspace"><header class="seal-result-heading"><h4>${model.remote ? '单证通印章识别结果' : '印章识别结果'}</h4><span class="seal-adoption${model.adopted ? ' is-adopted' : ''}">${escapeHtml(model.status)}</span></header>
    <div class="seal-final-text">${escapeHtml(model.text || model.emptyText)}</div>
    ${model.warning ? `<p class="seal-result-warning">${escapeHtml(model.warning)}</p>` : ''}
    <div class="seal-image-entry">${button(model.preferredLabel, model.preferred, '查看印章图片')}${model.pageUrl ? '<button type="button" class="text-button" data-seal-location>查看原图位置 ›</button>' : ''}<small>${model.remote ? model.processed ? '在左侧查看上传图与单证通返回图' : '在左侧查看上传图' : '在左侧查看原图与处理图'}</small></div>
    ${model.fields.length ? `<div class="seal-result-fields">${model.fields.map(row).join('')}</div>` : ''}
    ${model.otherCandidate ? `<details class="seal-other-candidate"><summary>${model.adopted ? '其他识别读数' : '待核对候选'}</summary><p>${escapeHtml(model.otherCandidate)}</p></details>` : ''}
    ${formFields}${process}</section>`;
}

export function bindSealWorkspaces(root, items, previewSeal, record = {}) {
  if (!root?.querySelectorAll || !items.length) return;
  const panels = [...root.querySelectorAll('[data-seal-workspace-panel]')];
  if (!panels.length) return;
  let selected = preferredSealIndex(record, items);
  const selection = () => ({label: sealWorkspaceLabel(items[selected], selected), ...sealWorkspaceModel(items[selected])});
  const show = (url, label, evidenceSelected = false) => previewSeal?.({...selection(), url, evidenceLabel: label, evidenceSelected});
  const activate = (index, preview) => {
    selected = index;
    panels.forEach((panel, i) => { panel.hidden = i !== index; });
    root.querySelectorAll('[data-seal-workspace-select]').forEach(button => {
      button.setAttribute('aria-pressed', String(Number(button.dataset.sealWorkspaceSelect) === index));
    });
    if (preview) show(selection().preferred, selection().preferredLabel);
  };
  root.querySelectorAll('[data-seal-workspace-select]').forEach(button => {
    button.addEventListener('click', () => activate(Number(button.dataset.sealWorkspaceSelect), true));
  });
  root.querySelectorAll('[data-seal-evidence-url]').forEach(button => {
    button.addEventListener('click', () => {
      root.querySelectorAll('[data-seal-evidence-url]').forEach(node => node.setAttribute('aria-pressed', String(node === button)));
      show(button.dataset.sealEvidenceUrl, button.dataset.sealEvidenceLabel, true);
    });
  });
  root.querySelectorAll('[data-seal-location]').forEach(button => {
    button.addEventListener('click', () => {
      const model = selection();
      show(model.pageUrl, model.pageLabel);
    });
  });
  activate(selected, false);
  return () => show(selection().preferred, selection().preferredLabel);
}
