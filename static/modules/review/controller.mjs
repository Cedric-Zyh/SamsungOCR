import {createReviewView} from './view.mjs';
import {createApiClients} from '../core/api.mjs';
import {localToday, statusPill, escapeHtml} from '../core/ui.mjs';
import {createReviewImage} from './review_image.mjs';
import {createReviewPreview} from './review_preview.mjs';
import {reviewReadiness, reviewKeyboardAction} from './review_readiness.mjs';
import {providerErrorIssues} from '../core/provider_errors.mjs';
import {createReviewEditors} from './editors.mjs';
import {createReviewSubmission} from './submission.mjs';
import {createReviewStandard} from '../seals/review_standard.mjs';
import {createSampleAnnotationSubmission} from './sample_annotations.mjs';
import {createSampleBrowse} from './sample_browse.mjs';
import {createReviewRunHistory} from './run_history.mjs';
import {createSealPreview} from './seal_preview.mjs';
import {sealWorkspaceModel, preferredSealIndex, sealWorkspaceLabel} from './seal_workspace.mjs';
import {sealWorkspaceArtifacts} from './seal_artifacts.mjs';
import {dateWorkspaceModel, requirementWorkspaceModel} from './region_workspace.mjs';
import {reviewEvidencePage, savedPageComparison, recordedPageComparison} from './page_location.mjs';
import {reviewPageRegions} from './page_regions.mjs';

const optionalStageReasons = new Set([
  '部分识别：未执行项目不能据此判定整单通过',
  '本次为部分识别，未执行项目不参与整单通过判定',
]);

export function createReview({
  environment, ui, reviewNavigation, reviewState, api, services = createApiClients(api), ReceiptWorkbench, fieldSchema, fieldEditor,
  renderProductTable, renderArtifacts, renderHistory, renderGroundTruth, loadReviewQueue,
  continueReview, refreshVisibleResults, retryOne,
  startReviewScope, markReviewSaved, getReviewScope, ensureReviewScope, retrySample, getRecordBrowse
}) {
  services = services && typeof services === 'object' ? services : createApiClients(api);
  const {document, window, location} = environment;
  const {$, $$, toast} = ui;
  const reviewImage = createReviewImage({environment, ui, reviewState});
  const reviewPreview = createReviewPreview({environment, ui});
  let evidenceSource = null;
  let activeSealPreview = null;
  let recordBrowse = null;
  let imageRequest = 0;
  const pageComparisonInputs = new Map();
  const sealPreview = createSealPreview({environment, ui, showSource: (source, options) => {
    evidenceSource = source;
    let index = reviewState.reviewImages.findIndex(image => image.group === source.group);
    if (index < 0) index = reviewState.reviewImages.push({...source, location: null}) - 1;
    setReviewImage(index, `${source.label} · 可拖动与缩放`, {evidence: true, ...options});
  }});
  const sampleBrowse = createSampleBrowse({ui, reviewState, openReview});
  const runHistory = createReviewRunHistory({environment, ui, reviewState, services});

  const {submitReview} = createReviewSubmission({
    ui, reviewState, services, currentReadiness, syncReviewReadiness,
    markReviewSaved: (id, status) => {
      markReviewSaved(id, status);
      reviewNavigation?.trackSaved?.(reviewState.current);
    },
    continueReview, refreshVisibleResults
  });
  const saveSampleAnnotations = createSampleAnnotationSubmission({
    ui, reviewState, services, renderHistory, refreshVisibleResults,
  });

  function currentReadiness() {
    const item = reviewState.current || {}, content = $('#review-content');
    const value = name => $(`[name="${name}"]`, content)?.value || '';
    const seal = value('seal_confirmed_match');
    return reviewReadiness(item, {
      requiredDate: value('field:要求到货'), actualDate: value('actual_date'),
      dateConfirmed: value('actual_date_confirmed') === 'true', sealText: value('seal_text'),
      sealRequirement: value('field:签章要求'), sealConfirmed: seal === '' ? null : seal === 'true',
    });
  }

  function syncReviewReadiness() {
    if (!reviewState.current) return;
    const content = $('#review-content'), readiness = currentReadiness();
    const status = $('[data-review-readiness]', content);
    if (status) {
      status.textContent = reviewState.reviewSaving ? '正在保存，请稍候…' : readiness.message;
      status.dataset.tone = reviewState.reviewSaving ? 'saving' : readiness.ready ? 'ready' : 'warning';
    }
    const pass = $('[data-confirm-pass]', content);
    pass.disabled = reviewState.reviewSaving || !readiness.ready;
    pass.title = readiness.ready ? '确认本单通过并继续下一张（⌘ / Ctrl + Enter）' : readiness.message;
    for (const key of ['date', 'seal']) {
      const ready = readiness[`${key}Ready`];
      $(`[data-check-card="${key}"]`, content).classList.toggle('check-attention',
        ReceiptWorkbench.participatesInDecision(reviewState.current, key) && !ready);
      $(`[data-check-badge="${key}"]`, content).innerHTML = statusPill(readiness[`${key}Status`]);
      const summary = $(`[data-check-summary="${key}"]`, content);
      if (summary) {
        const value = ready ? ($(`[name="${key === 'date' ? 'actual_date' : 'seal_text'}"]`, content)?.value || '').trim() : '';
        summary.textContent = value;
        summary.title = value;
        summary.hidden = !value;
      }
    }
    const failures = providerErrorIssues(reviewState.current);
    const issues = [...failures, ...readiness.issues, ...ReceiptWorkbench.issues(reviewState.current).filter(issue =>
      !optionalStageReasons.has(String(issue.message).trim())
      && !['date', 'seal'].includes(issue.target) && !failures.some(error => issue.message.includes(error.message)))];
    $('[data-status-summary]', content).innerHTML = `<div class="review-issue-heading"><strong>${issues.length ? `${issues.length} 项待核对` : '核验信息已齐全'}</strong></div>${issues.length ? `<div class="review-issue-list">${issues.map(issue => `<button type="button" data-issue-target="${issue.target}" aria-pressed="false" title="${escapeHtml(issue.message)}"><span>${escapeHtml(issue.message)}</span><span aria-hidden="true">›</span></button>`).join('')}</div>` : ''}`;
  }

  function canLeaveReview({discard = true} = {}) {
    if (reviewState.reviewSaving) { toast('正在保存，请稍候'); return false; }
    if (reviewState.reviewDirty && !window.confirm('当前修改尚未保存，离开会丢弃修改。是否继续？')) return false;
    if (discard) reviewState.reviewDirty = false;
    return true;
  }
  function setReviewDirty() {
    reviewState.reviewDirty = true;
    reviewState.reviewEditVersion++;
    const saveState = $('[data-save-state]');
    saveState.textContent = '有未保存的修改';
    saveState.classList.remove('saved');
    saveState.classList.add('unsaved');
    syncReviewReadiness();
  }
  const {setupDateConfirmation, setupSealConfirmation, setupSignatureConfirmation} = createReviewEditors({
    ReceiptWorkbench, $, $$, statusPill, escapeHtml, setReviewDirty
  });
  const renderStandard = createReviewStandard({ui, reviewState, services, syncReviewReadiness, onSaved: item => {
    reviewState.current = item;
    renderReview(item, item.id, reviewState.reviewMode);
    $('[data-check-card="seal"]', $('#review-content')).open = true;
    $('[data-seal-standard]', $('#review-content')).scrollIntoView({block: 'nearest'});
    Promise.allSettled([renderHistory(), ...(reviewState.sampleView ? [renderGroundTruth()] : []), refreshVisibleResults()]);
  }});
  const renderReviewForm = createReviewView({
    ui, reviewState, ReceiptWorkbench, fieldSchema, fieldEditor, renderProductTable,
    setupDateConfirmation, setupSealConfirmation, setupSignatureConfirmation, applyReviewMode,
    focusReviewImage, reviewImage, reviewPreview, setReviewImage, focusReviewIssue,
    renderArtifacts, canLeaveReview, retryOne, submitReview, saveSampleAnnotations, setReviewDirty, syncReviewReadiness, renderStandard,
    returnPresentation: () => reviewNavigation.presentation()
  });
  function renderReview(item, id, mode, options) {
    runHistory.clear();
    activeSealPreview = null;
    pageComparisonInputs.clear();
    renderReviewForm(item, id, mode, options);
    runHistory.setContext({...item, id}, {sample: reviewState.sampleView});
  }
  function showReviewEmpty({loading = false, error = ''} = {}) {
    runHistory.clear();
    reviewPreview.cancel();
    reviewImage.clearLocation();
    reviewImage.clearPageLayers();
    pageComparisonInputs.clear();
    reviewState.current = null;
    sampleBrowse.clear();
    recordBrowse = null;
    reviewState.sampleBrowseContext = null;
    reviewState.reviewDirty = false;
    $('#review-modal').classList.add('hidden');
    $('#review-empty').classList.remove('hidden');
    const deferred = reviewState.reviewDeferred.size;
    $('#review-empty').classList.toggle('is-loading', loading);
    $('#review-empty').classList.toggle('has-error', !!error);
    $('#review-empty').setAttribute('aria-busy', String(loading));
    $('#review-empty h2').textContent = loading ? '正在加载回单…' : error ? '回单暂时无法加载' : deferred ? '本轮复核已结束' : '当前范围没有待复核回单';
    $('#review-empty p').textContent = loading ? '正在准备当前范围的复核内容。' : error || (deferred ? `${deferred} 张已保存，留待稍后处理。` : '可以关闭窗口返回回单管理，选择其他回单继续复核。');
    $('#review-revisit').classList.toggle('hidden', loading || !!error || !deferred);
  }
  function setReviewImage(index, note = '', options = {}) {
    const evidence = options.evidence || (options.retry && evidenceSource);
    if (!evidence) { sealPreview.clear(); evidenceSource = null; }
    const source = evidence ? evidenceSource : reviewState.reviewImages?.[index], content = $('#review-content');
    const record = reviewState.current || {};
    const request = ++imageRequest;
    const wholePage = source?.group === 'page' || source?.group === 'cover';
    const evidencePage = wholePage && reviewEvidencePage(record);
    const showsEvidence = evidencePage && [evidencePage.url, evidencePage.previewUrl].includes(source.url);
    const page = showsEvidence ? evidencePage : wholePage && reviewEvidencePage(record, false);
    const requirement = requirementWorkspaceModel(record);
    const imageReady = $('[data-image-viewport]', content)?.dataset.imageState === 'ready';
    const preserveView = Boolean(options.preserveView && imageReady);
    reviewState.reviewImageIndex = index;
    $$('[data-image-source-group]', content).forEach(button => {
      const group = button.dataset.imageSourceGroup;
      const available = reviewState.reviewImages?.some(image => image.group === group)
        || (group === 'date' && dateWorkspaceModel(record).pageUrl)
        || (group === 'seal' && sealWorkspaceArtifacts(record).some(item => sealWorkspaceModel(item).preferred))
        || (group === 'requirement' && (requirement.original || requirement.processed || requirement.pageUrl));
      button.disabled = !available;
      if (group === 'cover') button.classList.toggle('hidden', !available);
      button.setAttribute('aria-pressed', String(!!source && group === source.group));
    });
    $$('[data-focus-image]', content).forEach(button => button.setAttribute('aria-pressed', String(button.dataset.focusImage === source?.group)));
    const regions = showsEvidence ? reviewPageRegions(record) : [];
    reviewImage.reset({preserveView});
    reviewPreview.show(source, {
      caption: note || (wholePage ? `${source.label}${regions.length ? ' · 点击框放大定位' : ''}`
        : source ? `${source.label} · 原色裁剪图，可拖动与缩放` : '当前记录没有保存可用的预览图片'),
      alt: source ? `${reviewState.current.filename} · ${source.label}` : '',
      canFallback: !wholePage && reviewState.reviewImages.some(image => image.group === 'page'),
      retry: options.retry,
      focusTarget: options.focusTarget,
      preserveView,
    });
    if (source?.location) reviewImage.locate(source.location, source.locationLabel);
    if (!page) return;
    reviewImage.showPageLayers(regions, {onHover: highlightPageSeal});
    const comparison = savedPageComparison(page);
    if (comparison && comparison.url !== source.url) reviewImage.setPageComparison(comparison);
    else if (!comparison && page.recordId && (page.upload || (showsEvidence && record.page_group?.footer_result_id))) {
      const service = services[reviewState.sampleView ? 'samples' : 'records'];
      if (!service?.recognitionCalls) return;
      if (!pageComparisonInputs.has(page.recordId)) {
        pageComparisonInputs.set(page.recordId, Promise.resolve().then(() => service.recognitionCalls(page.recordId))
          .then(calls => recordedPageComparison(page, calls), () => null));
      }
      pageComparisonInputs.get(page.recordId).then(input => {
        if (input && input.url !== source.url && request === imageRequest && reviewState.current === record) reviewImage.setPageComparison(input);
      });
    }
  }
  function highlightPageSeal(region) {
    const content = $('#review-content');
    const readout = $('[data-page-seal-readout]', content);
    const text = region ? `${region.label} · ${region.detail?.text || region.detail?.emptyText || '未保存识别结果'}` : '';
    if (readout) {
      readout.hidden = !region;
      readout.textContent = text;
      readout.title = text;
    }
    $('[data-check-card="seal"]', content)?.classList.toggle('is-page-seal-linked', Boolean(region));
    $$('[data-seal-workspace-select],[data-seal-workspace-panel]', content).forEach(node => {
      const index = Number(node.dataset.sealWorkspaceSelect ?? node.dataset.sealWorkspacePanel);
      node.classList.toggle('is-page-seal-linked', index === region?.sealIndex);
    });
  }
  function showSealRegion(detail, focusTarget) {
    if (!detail?.original && !detail?.processed) return false;
    previewSeal({...detail, url: detail.preferred || detail.processed || detail.original,
      evidenceLabel: detail.preferredLabel || (detail.processed ? detail.processedLabel || '处理后' : detail.originalLabel || '印章原图')}, focusTarget);
    return true;
  }
  function focusReviewImage(group, focusTarget) {
    const activeGroup = reviewState.reviewImages?.[reviewState.reviewImageIndex]?.group;
    if ((group === 'page' || group === 'cover') && group === activeGroup && reviewImage.restorePageView()) return;
    if (group === 'date' || group === 'requirement') {
      const detail = group === 'date' ? dateWorkspaceModel(reviewState.current || {}) : requirementWorkspaceModel(reviewState.current || {});
      if (detail.original || detail.processed || detail.pageUrl) {
        previewRegion(detail, focusTarget);
        return;
      }
    }
    if (group === 'seal') {
      const item = reviewState.current;
      const artifacts = sealWorkspaceArtifacts(item);
      const selected = preferredSealIndex(item, artifacts);
      const artifact = artifacts[selected];
      const detail = activeSealPreview?.id === item?.id ? activeSealPreview.detail
        : artifact ? {label: sealWorkspaceLabel(artifact, selected), ...sealWorkspaceModel(artifact)} : null;
      if (showSealRegion(detail, focusTarget)) return;
    }
    const index = reviewState.reviewImages.findIndex(source => source.group === group);
    const label = {date: '日期', seal: '印章', requirement: '签章要求'}[group];
    setReviewImage(Math.max(0, index), index < 0 && label ? `没有保存${label}区域图，请在整页回单中核对。` : '', {focusTarget});
  }
  function previewRegion(detail, focusTarget) { sealPreview.show(detail, focusTarget); }
  function previewSeal(detail, focusTarget) {
    activeSealPreview = {id: reviewState.current?.id, detail};
    sealPreview.show(detail, focusTarget);
  }
  function focusReviewIssue(target) {
    const content = $('#review-content');
    const hasRegion = target === 'date' || target === 'seal';
    const selector = hasRegion ? `[data-check-card="${target}"]` : `[data-review-panel="${target}"]`;
    const element = $(selector, content);
    for (let parent = element; parent && parent !== content; parent = parent.parentElement) { if (parent.tagName === 'DETAILS') parent.open = true; }
    $$('[data-review-panel],[data-check-card]', content).forEach(panel => panel.classList.remove('review-focus-target'));
    $$('[data-issue-target]', content).forEach(button => {
      button.classList.toggle('is-active', button.dataset.issueTarget === target);
      button.setAttribute('aria-pressed', String(button.dataset.issueTarget === target));
    });
    if (element) {
      element.classList.add('review-focus-target');
      element.scrollIntoView({
        block: 'center',
        inline: 'nearest',
        behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ? 'auto' : 'smooth'
      });
      if (element.matches('input,textarea')) element.focus({preventScroll:true});
    }
    if (hasRegion) focusReviewImage(target, element);
  }
  async function openReview(id, {mode = 'review', sample = false, preview = false, origin = '', browseIds = [], sampleBrowseContext = null, imageGroup = '', afterSave = false, isCurrent, onOpened} = {}) {
    mode = sample || mode === 'view' ? 'view' : 'review';
    if (!canLeaveReview({discard:false})) {
      if (reviewState.current && document.body.dataset.activePage === 'review') reviewNavigation.restoreCurrent();
      return;
    }
    reviewState.reviewIntent = (reviewState.reviewIntent || 0) + 1;
    const editVersion = reviewState.reviewEditVersion;
    const returnContext = reviewNavigation.capture({sample, origin});
    const originHash = location.hash;
    const requestId = reviewState.reviewRequest = (reviewState.reviewRequest || 0) + 1;
    const canPresent = () => {
      if (requestId !== reviewState.reviewRequest || location.hash !== originHash || (isCurrent && !isCurrent())) return false;
      if (!reviewState.reviewSaving && reviewState.reviewEditVersion === editVersion) return true;
      if (reviewState.current) reviewNavigation.restoreCurrent();
      toast('加载期间有新的修改，已保留当前回单，请保存后再切换。', 'warning');
      return false;
    };
    const item = await (sample ? services.samples.get(id) : services.records.get(id));
    if (!canPresent()) return;
    let browseContext = recordBrowse;
    if (!sample && !browseContext && (returnContext?.hash || origin) !== '#seal-center' && getRecordBrowse) {
      try { browseContext = await getRecordBrowse(id, mode); }
      catch (error) {
        if (!canPresent()) return;
        toast(`翻页列表暂时无法加载：${error.message}`, 'warning');
      }
    }
    if (!canPresent()) return;
    if (!sample) ensureReviewScope(item);
    reviewState.sampleView = sample;
    reviewState.current = item; reviewState.reviewDirty = false; reviewState.reviewMode = mode;
    reviewState.sampleBrowseContext = sample ? sampleBrowseContext : null;
    recordBrowse = sample ? null : browseContext;
    reviewNavigation.accept(returnContext);
    const replaceFocusedForm = $('#review-content').contains?.(document.activeElement);
    renderReview(item, id, mode, {afterSave});
    if (imageGroup || (sample && preview)) focusReviewImage(imageGroup || 'page');
    sampleBrowse.setContext(sample ? browseIds : recordBrowse?.items.map(row => row.id) || []);
    reviewNavigation.enter({id, mode, sample});
    if (!sample) reviewNavigation.trackRecord?.(id, recordBrowse);
    else reviewNavigation.trackSample?.(id, sampleBrowseContext);
    if (replaceFocusedForm) {
      $('#review-title').setAttribute('tabindex', '-1');
      $('#review-title').focus({preventScroll: true});
    }
    onOpened?.();
    await Promise.allSettled([renderHistory(), ...(sample ? [renderGroundTruth()] : [loadReviewQueue(false)])]);
  }

  function applyReviewMode(mode, id, content) {
    const view = mode === 'view';
    content.dataset.reviewMode = mode;
    const note = $('[data-review-mode-note]', content);
    if (note) note.textContent = reviewState.sampleView ? '样单标注与备注可编辑保存 · Ctrl / ⌘ + S 保存 · 使用当前配置可重新测试' : view ? '可直接加入或替换标准章 · 修改核验内容请进入复核' : '';
    $('[data-review-readiness]', content).classList.toggle('hidden', view);
    $('[data-review-shortcuts]', content).classList.toggle('hidden', view);
    $('[data-enter-review]', content).classList.toggle('hidden', !view);
    if (reviewState.sampleView) $('[data-save-sample]', content).classList.remove('hidden');
    for (const selector of ['[data-retry]', '[data-save-pending]', '[data-confirm-fail]', '[data-confirm-pass]']) {
      $(selector, content).classList.toggle('hidden', view);
    }
    if (!view) return;
    for (const element of $$('input, textarea, select', content)) {
      if (reviewState.sampleView && element.closest('[data-sample-annotations]')) continue;
      if (element !== $('[data-standard-rotation]', content)) element.disabled = true;
    }
    for (const selector of [
      '[data-date-choice]', '[data-date-accept]', '[data-date-change]',
      '[data-seal-choice]', '[data-seal-change]',
      '[data-signature-choice]', '[data-signature-change]'
    ]) $$(selector, content).forEach(element => element.setAttribute('disabled', 'disabled'));
    const entry = $('[data-enter-review]', content);
    entry.textContent = reviewState.sampleView ? '重新测试' : '进入复核';
    const sample = reviewState.current;
    entry.addEventListener('click', async () => {
      if (reviewState.sampleView) {
        if (reviewState.reviewDirty) return toast('请先保存标注与备注，再重新测试', 'warning');
        entry.disabled = true;
        entry.textContent = '提交中…';
        try {
          if (await retrySample?.(sample?.filename) && reviewState.current === sample && note) {
            note.textContent = '已加入测试队列 · 当前显示上次测试结果';
          }
        } finally {
          entry.disabled = false;
          entry.textContent = '重新测试';
        }
      } else if (recordBrowse?.scope) {
        try { await startReviewScope(recordBrowse.scope, {recordId: id}); }
        catch (error) { toast(error.message, 'danger'); }
      } else openReview(id, {mode: 'review'});
    });
  }

  function dismissReview() {
    runHistory.clear();
    sealPreview.clear();
    evidenceSource = null;
    activeSealPreview = null;
    reviewPreview.cancel();
    reviewImage.clearLocation();
    reviewImage.clearPageLayers();
    pageComparisonInputs.clear();
    reviewState.current = null;
    reviewState.sampleView = false;
    reviewState.sampleBrowseContext = null;
    sampleBrowse.clear();
    recordBrowse = null;
    reviewState.reviewDirty = false;
    reviewState.reviewIntent = (reviewState.reviewIntent || 0) + 1;
    reviewState.reviewRequest = (reviewState.reviewRequest || 0) + 1;
    reviewState.queueRequest = (reviewState.queueRequest || 0) + 1;
    reviewState.reviewQueueController?.abort();
  }
  function closeModal() {
    if (!canLeaveReview()) return;
    reviewNavigation.close();
  }

  async function openBatchReview() {
    await startReviewScope(getReviewScope());
  }

  function initialize() {
    sampleBrowse.initialize();
    runHistory.initialize();
    $$('[data-close-modal]').forEach(node => node.addEventListener('click', closeModal));
    $('#review-dialog')?.addEventListener('cancel', event => {
      event.preventDefault();
      if (runHistory.isOpen()) { runHistory.close(); return; }
      closeModal();
    });
    document.addEventListener('keydown', async event => {
      if (document.body.dataset.activePage !== 'review' || !reviewState.current) return;
      if (['ArrowLeft', 'ArrowRight'].includes(event.key)) {
        if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
          || runHistory.isOpen() || event.target.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="slider"]')) return;
        const dialog = event.target.closest?.('dialog');
        if (dialog && dialog !== $('#review-dialog')) return;
        event.preventDefault();
        await sampleBrowse.move(event.key === 'ArrowLeft' ? -1 : 1);
        return;
      }
      const action = reviewKeyboardAction(event);
      if (!action) return;
      event.preventDefault();
      if (runHistory.isOpen() && ['save', 'pass', 'date', 'seal'].includes(action)) return;
      if (reviewState.reviewSaving) return;
      if (reviewState.sampleView && action === 'save') { saveSampleAnnotations(); return; }
      if (reviewState.reviewMode === 'view' && ['save', 'pass'].includes(action)) {
        toast('当前为只读查看模式，请先进入复核。', 'warning');
        return;
      }
      if (action === 'save') submitReview('待复核', '需人工复核');
      else if (action === 'pass') {
        if (currentReadiness().ready) submitReview('确认通过', '通过');
        else toast(currentReadiness().message, 'warning');
      } else if (action === 'date' || action === 'seal') focusReviewIssue(action);
      else reviewImage.zoom(action === 'zoom-in' ? 'in' : 'out');
    });

    $('#open-batch-review').addEventListener('click', openBatchReview);

    reviewState.reviewDay ??= localToday();

  }

  return {initialize, canLeaveReview, setReviewDirty, syncReviewReadiness, showReviewEmpty, setReviewImage, focusReviewImage, focusReviewIssue, openReview, setupDateConfirmation, setupSealConfirmation, submitReview, dismissReview, closeModal, openBatchReview, previewSeal, previewRegion};
}
