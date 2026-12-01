import {escapeHtml} from '../core/ui.mjs';
import {normalizedPageBox, sealImageUrl} from './page_location.mjs';

/** The region toolbar selects a crop, an aligned derivative, or its full page. */
export function createSealPreview({environment, ui, showSource}) {
  let toolbar = null, previousUrl = '';
  function clear() {
    toolbar?.remove(); toolbar = null;
    previousUrl = '';
  }
  function show(detail, focusTarget) {
    const previous = previousUrl;
    clear();
    const content = ui.$('#review-content'), viewport = ui.$('[data-image-viewport]', content);
    if (!viewport) return;
    const original = sealImageUrl(detail.original), processed = sealImageUrl(detail.processed);
    const location = normalizedPageBox(detail.location);
    const page = location ? sealImageUrl(detail.pageUrl) : '';
    const comparison = (detail.comparison || []).map(sealImageUrl).filter(Boolean);
    const hasUpload = Boolean(detail.remote && original && comparison[1] === original);
    const aligned = page && hasUpload ? '' : comparison.find(url => url !== original && url !== processed) || '';
    const source = sealImageUrl(detail.url) || sealImageUrl(detail.preferred) || processed || original || page;
    if (!source) return;
    const modes = [
      ['page', '原图定位', page], ['original', detail.originalLabel || '原图', !page || hasUpload ? original : ''],
      ['processed', detail.processedLabel || '处理后', processed], ['aligned', detail.comparisonLabel || '同位置处理图', aligned],
    ].filter(([, , url]) => url);
    toolbar = environment.document.createElement('div');
    toolbar.className = 'seal-preview-toolbar';
    toolbar.innerHTML = `<strong>${escapeHtml(detail.label)}</strong><div role="group" aria-label="${escapeHtml(detail.label)}图片显示方式">${
      modes.map(([key, label]) => `<button type="button" class="mini-button" data-seal-preview-mode="${key}" aria-pressed="false">${escapeHtml(label)}</button>`).join('')
    }</div><span data-seal-preview-label></span>`;
    viewport.before(toolbar);
    const controls = toolbar.querySelectorAll('[data-seal-preview-mode]');
    previousUrl = previous;
    const display = (url, label, mode, {preserveSelection = false, target} = {}) => {
      toolbar.querySelector('[data-seal-preview-label]').textContent = label;
      if (!preserveSelection) content.querySelectorAll('[data-seal-evidence-url], [data-region-evidence-url]').forEach(button => button.setAttribute('aria-pressed', 'false'));
      controls.forEach(button => button.setAttribute('aria-pressed', String(button.dataset.sealPreviewMode === mode)));
      const onPage = mode === 'page';
      const preserveView = !onPage && (url === previousUrl || (comparison.includes(previousUrl) && comparison.includes(url)));
      previousUrl = url;
      showSource({group: onPage ? 'page' : (detail.group || 'seal'), label: `${detail.label} · ${label}`, url,
        location: onPage ? location : null, locationLabel: detail.label},
      {focusTarget: target, preserveView});
    };
    controls.forEach(button => button.addEventListener('click', () => {
      const [mode, label, url] = modes.find(([key]) => key === button.dataset.sealPreviewMode);
      display(url, mode === 'page' ? detail.pageLabel || '整页定位' : label, mode);
    }));
    const mode = modes.find(([, , url]) => url === source);
    display(source, detail.evidenceLabel || (mode?.[0] === 'page' ? detail.pageLabel || '整页定位'
      : (source === detail.preferred ? detail.preferredLabel : '') || mode?.[1] || '识别依据'),
      mode?.[0] || 'evidence', {preserveSelection: detail.evidenceSelected, target: focusTarget});
  }
  return {show, clear};
}
