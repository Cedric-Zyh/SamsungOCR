import {escapeHtml} from '../core/ui.mjs';
import {createSampleStatistics} from './statistics.mjs';
import {createCompanyMarks, companyRowMarkup, requirementRowMarkup} from './company_marks.mjs';
import {createSampleLibrary} from './library.mjs';
import {createResultFilters, hasResultFilters, matchesResultFilters} from './result_filters.mjs';
import {createSampleThumbnails} from './thumbnails.mjs';
import {createSampleExecutionMenu} from './execution_menu.mjs';
import {createSampleRunProgress} from './run_progress.mjs';
import {createSampleDataSession} from './data_session.mjs';
import {danzhengtongBranchBadges, replaceDanzhengtongMarkup} from '../workbench/danzhengtong_status.mjs';

const PAGE_SIZE = 6;
const VIEW_STORAGE_KEY = 'sample-library-view-v1';
const MODE_STORAGE_KEY = 'sample-execution-mode-v1';
const executionModes = {
  all: {label: '本地 + 清瞳 + 单证通', note: '按当前方案运行三种识别方式'},
  both: {label: '本地 + 单证通', note: '本地与单证通一起运行'},
  local: {label: '只本地', note: '仅运行当前方案中的本地模型'},
  qingtong: {label: '只清瞳', note: '仅识别印章，沿用已有字段核对'},
  danzhengtong: {label: '只单证通 · 两项都测', note: '测试单证通签收区与印章，保留本地和清瞳结果'},
  danzhengtong_page: {label: '单证通 · 只测签收区（含日期）', note: '上传去章色后的签收区，识别手写签名和日期'},
  danzhengtong_seal: {label: '单证通 · 只测印章', note: '识别印章，沿用已有字段和日期'},
};
const danzhengtongOnly = new Set(['danzhengtong', 'danzhengtong_page', 'danzhengtong_seal']);
const actionIcons = {
  preview: '<path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
  result: '<path d="M6 3h9l4 4v14H6zM14 3v5h5M9 12h7M9 16h5"/>',
  run: '<path d="M20 7v5h-5M20 12a8 8 0 1 1-2-5"/>',
  play: '<path d="m8 5 11 7-11 7z"/>',
};
const actionIcon = key => `<svg viewBox="0 0 24 24" aria-hidden="true">${actionIcons[key]}</svg>`;
export const sampleImageUrl = (name, thumbnail = false) =>
  `/api/samples/image/${encodeURIComponent(name)}${thumbnail ? '?thumbnail=1' : ''}`;

export function sampleScope(items, {company = '', search = '', status = '', requirement = null, resultFilters = {}} = {}) {
  const query = search.trim().toLocaleLowerCase();
  return items.filter(item => (!company || item.company === company)
    && (requirement === null || (item.requirement_key || '') === requirement)
    && (!query || item.filename.toLocaleLowerCase().includes(query)) && (!status || item.status === status)
    && matchesResultFilters(item, resultFilters));
}

export function sampleCompanyProgress(items) {
  const counts = emptyProgress();
  for (const item of items) addProgress(counts, item.status);
  return progressLabel(counts);
}

const emptyProgress = () => ({total: 0, completed: 0, running: 0, partial: 0, failed: 0});
function addProgress(counts, status) {
  counts.total++;
  if (status === '已完成') counts.completed++;
  else if (status === '测试中') counts.running++;
  else if (status === '部分完成') counts.partial++;
  else if (status === '运行失败') counts.failed++;
}
function progressLabel({total, completed, running, partial, failed}) {
  const state = total && completed === total ? 'complete' : running ? 'running' : failed ? 'failed' : completed || partial ? 'partial' : 'untested';
  const label = state === 'complete' ? '✓ 已测完' : running ? `测试中 · 已完成 ${completed}/${total}`
    : failed ? `已完成 ${completed}/${total} · ${failed} 张失败`
    : partial ? `已完成 ${completed}/${total} · ${partial} 张部分完成` : completed ? `已完成 ${completed}/${total}` : '未测试';
  return {state, label, title: `共 ${total} 张，已完成 ${completed} 张，部分完成 ${partial} 张，测试中 ${running} 张，运行失败 ${failed} 张。已测完表示测试执行完成，不代表识别结果全部正确。`};
}

/** Build directory progress in one pass, regardless of company/group count. */
export function sampleProgressIndex(items) {
  const all = emptyProgress(), companies = new Map(), groups = new Map();
  for (const item of items) {
    const status = item.status, name = item.company, key = item.requirement_key || '';
    if (!companies.has(name)) companies.set(name, emptyProgress());
    if (!groups.has(name)) groups.set(name, new Map());
    if (!groups.get(name).has(key)) groups.get(name).set(key, emptyProgress());
    addProgress(all, status);
    addProgress(companies.get(name), status);
    addProgress(groups.get(name).get(key), status);
  }
  return (company = '', requirement = null) => progressLabel(!company ? all
    : (requirement === null ? companies.get(company) : groups.get(company)?.get(requirement)) || emptyProgress());
}

export function sampleCard(item, selected, evidence = '') {
  const filename = escapeHtml(item.filename), busy = item.status === '测试中';
  const checks = [['日期', item.checks?.date], ['印章', item.checks?.seal], ['签名', item.signature]];
  const checkRow = () => `<p class="sample-card-checks">${checks.map(([label, value]) => {
    const match = value === '匹配', neutral = value === '未执行' || (label === '签名' && value === '未识别');
    return `<span${match && label === '日期' ? ' class="sample-date-match"' : ''} data-match="${match ? 'true' : neutral ? '' : 'false'}">${label} ${escapeHtml(value || '未执行')}</span>`;
  }).join('')}</p>`;
  const remote = item.danzhengtong;
  const branches = remote?.status === 'cancelled' ? '<p class="sample-card-checks"><span>单证通已结束</span></p>' : danzhengtongBranchBadges(remote);
  const regularDone = !danzhengtongOnly.has(item.execution_mode) && ['succeeded', 'failed'].includes(item.job_status);
  const pendingNote = branches ? (regularDone ? '常规识别已结束' : '')
    : `${regularDone ? '常规识别已结束 · ' : ''}单证通${escapeHtml(remote?.label || '')}`;
  const detail = remote?.pending
    ? `${item.result_id && (item.retained_results || remote.rechecking) ? checkRow() : ''}${pendingNote ? `<p class="sample-card-checks">${pendingNote}</p>` : ''}`
    : item.status === '已完成' || item.status === '部分完成'
    ? checkRow()
    : remote?.branch_failed ? '' : `${item.result_id && item.retained_results ? checkRow() : ''}<p class="${item.error ? 'sample-card-error' : ''}"${item.error ? ` title="${escapeHtml(item.error)}"` : ''}>${escapeHtml(item.error || (busy ? item.job_status === 'queued' ? '等待测试…' : '正在识别…' : '尚无测试结果'))}</p>`;
  const retryButtons = [[remote?.page, 'page', remote?.page?.input_kind === 'signing_area' ? '签收区' : '整页'],
    [remote?.stamps, 'seal', '印章']]
    .filter(([branch]) => branch?.retryable)
    .map(([, branch, label]) => `<button type="button" class="mini-button" data-sample-dzt-retry="${branch}">重试${label}</button>`).join('');
  return `<article class="sample-card${selected ? ' is-selected' : ''}" data-filename="${filename}">
    <div class="sample-card-image"><button class="sample-thumbnail" type="button" data-sample-preview aria-label="预览 ${filename}"><img data-sample-src="${sampleImageUrl(item.filename, true)}" loading="lazy" alt="${filename} 样单缩略图"></button><label><input type="checkbox" data-sample-select aria-label="选择 ${filename}" ${selected ? 'checked' : ''} ${busy ? 'disabled' : ''}></label><span class="sample-state" data-status="${escapeHtml(item.status)}">${escapeHtml(item.status)}</span></div>
    <div class="sample-card-copy"><div class="sample-card-title"><h3>${filename}</h3>${executionModes[item.execution_mode] ? `<span class="sample-execution-badge" title="最近一次测试方式">${executionModes[item.execution_mode].label}</span>` : ''}</div>${detail}${branches}${remote?.status === 'waiting' ? '<button type="button" class="mini-button" data-sample-dzt-query>查询单证通结果</button>' : ''}${retryButtons ? `<div class="sample-card-retries">${retryButtons}</div>` : ''}${evidence}
    <div class="sample-card-actions"><button type="button" data-sample-preview>${actionIcon('preview')}<span>预览</span></button><button type="button" data-sample-result ${item.result_id ? '' : 'disabled'}>${actionIcon('result')}<span>测试结果</span></button><button type="button" data-sample-run ${busy ? 'disabled' : ''}>${actionIcon('run')}<span>${busy ? '测试中…' : item.result_id || item.status === '运行失败' ? '重新测试' : '运行测试'}</span></button></div></div></article>`;
}

export function createSampleCenter({environment, ui, services, flushSettings, openResult, openOriginal}) {
  const {$, $$, toast} = ui;
  let items = [], companies = [], company = '', status = '', page = 1;
  let requirement = null, requirementGroups = {}, expanded = new Set();
  let classificationRequirement = null;
  let selected = new Set(), running = false, lastRender = '';
  let submittingTests = false;
  let historyLoading = false, historyMarkup = '', historyRows = [];
  let view = 'grid';
  let executionMode = 'all';
  let companyMarkup = '';
  let thumbnailsCleared = false;
  let returnedSample = null, returnRequest = 0, listIntent = 0;
  let runPickerTrigger = null, runScopeMarkup = '', pageEditing = false;
  const thumbnails = createSampleThumbnails({environment});
  const runProgress = createSampleRunProgress({environment, ui, services, currentCompany: () => company});
  const executionMenu = createSampleExecutionMenu({environment, ui, modes: executionModes, changed: mode => {
    executionMode = mode;
    try { environment.window.localStorage?.setItem(MODE_STORAGE_KEY, executionMode); } catch {}
    syncSelection();
  }});
  const resultFilters = createResultFilters({environment, ui, changed: () => {
    listIntent++;
    closeRunPicker();
    resetPageInput();
    page = 1; selected.clear(); render({deferImages: true}); $('#sample-grid').scrollTop = 0;
  }});
  const companyMarks = createCompanyMarks({environment, ui, services, render: renderCompanies});
  const statistics = createSampleStatistics({environment, ui, services, openResult, openOriginal, imageUrl: sampleImageUrl});
  const dataSession = createSampleDataSession({
    list: revision => services.samples.list(revision),
    now: () => (environment.Date || Date).now(),
    isActive: () => running || runProgress.active(),
    onSnapshot: acceptSnapshot,
    onRefresh: async () => {
      await runProgress.refresh();
      runProgress.discover(items);
      $('#sample-feedback').textContent = '';
      if ($('#sample-history-dialog').open) await refreshHistory();
      await statistics.refresh();
    },
    onError: (error, {loaded}) => {
      $('#sample-feedback').textContent = `加载失败：${error.message}，正在等待恢复连接。`;
      if (!loaded) $('#sample-grid').innerHTML = '<div class="empty-state">样单暂时无法加载</div>';
    },
  });
  const library = createSampleLibrary({environment, ui, services,
    current: () => ({company, companies, selected, busy: running}),
    setBusy: busy => { running = busy; syncSelection(); },
    refresh: async importedCompany => {
      selected.clear();
      await load(true);
      if (importedCompany) {
        company = importedCompany; requirement = null; status = ''; page = 1;
        classificationRequirement = null;
        if (company !== '未分类') expanded.add(company);
        $('#sample-search').value = '';
        $('#sample-company-search').value = '';
        $('#sample-company-mark-filter [data-company-mark-filter=""]').click();
        resultFilters.reset();
      }
      renderCompanies(); render();
    },
  });
  const scope = () => sampleScope(items, {company, requirement, search: $('#sample-search').value, status,
    resultFilters: resultFilters.current()});
  const companyItems = () => sampleScope(items, {company});
  const groupItems = () => sampleScope(items, {company, requirement});
  const visible = () => scope().slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const browseIds = () => scope().filter(item => item.result_id).map(item => item.result_id);
  const scopeKey = () => JSON.stringify([company, requirement, $('#sample-search').value.trim(), status, resultFilters.current()]);
  const browseContext = () => ({filterKey: scopeKey(),
    rows: scope().map(item => ({id: item.result_id, filename: item.filename}))});

  function highlightReturnedSample() {
    let target;
    const matches = returnedSample?.filterKey === scopeKey();
    $$('#sample-grid [data-filename]').forEach(card => {
      const current = matches && card.dataset.filename === returnedSample.filename;
      card.classList.toggle('is-return-target', !!current);
      if (current) target = card;
    });
    return target;
  }

  async function restoreBrowsePosition(anchor) {
    const request = ++returnRequest, intent = listIntent;
    const canRestore = () => anchor && request === returnRequest && intent === listIntent
      && environment.location?.hash === '#samples' && environment.document.body?.dataset.activePage === 'samples'
      && anchor.filterKey === scopeKey() && !$('#sample-statistics-dialog').open;
    let restoredFilename, restoredPage;
    function restore(allowFallback) {
      if (!canRestore()) return;
      const rows = scope();
      const found = rows.findIndex(item => item.filename === anchor.filename);
      const index = found >= 0 ? found : allowFallback ? Math.min(anchor.offset, rows.length - 1) : -1;
      if (index < 0) return;
      const filename = rows[index].filename, targetPage = Math.floor(index / PAGE_SIZE) + 1;
      if (filename === restoredFilename && targetPage === restoredPage) return;
      restoredFilename = filename; restoredPage = page = targetPage;
      returnedSample = {filename, filterKey: anchor.filterKey};
      resetPageInput();
      render();
      const card = highlightReturnedSample();
      card?.scrollIntoView?.({block: 'nearest', inline: 'nearest', behavior: 'instant'});
      if (card) $('[data-sample-result]:not(:disabled), [data-sample-preview]', card)?.focus({preventScroll: true});
    }
    restore(false);
    await load(false, {conditional: Boolean(anchor)});
    restore(true);
  }

  function resetPageInput() {
    pageEditing = false;
    $('#sample-page-input').setAttribute('aria-invalid', 'false');
    $('#sample-page-error').textContent = '';
  }

  function runnableScope() {
    const scoped = requirement !== null || status || $('#sample-search').value.trim() || hasResultFilters(resultFilters.current());
    const choices = [
      {key: 'selected', label: '已选', rows: items.filter(item => selected.has(item.filename))},
      {key: 'page', label: '本页', rows: visible()},
      ...(scoped ? [{key: 'filtered', label: '当前筛选结果', rows: scope()}] : []),
      ...(company ? [{key: 'company', label: '当前公司全部', rows: companyItems(), confirmation: '本公司全部'}] : []),
      {key: 'all', label: '全部样单', rows: items, confirmation: '全部'},
    ];
    return choices.map(({key, label, rows, confirmation = ''}) => ({
      key, label, confirmation, names: rows.filter(item => item.status !== '测试中').map(item => item.filename),
    }));
  }

  function renderRunPicker(preferred = $('#sample-run-scope').value) {
    if (!runPickerTrigger) return;
    const select = $('#sample-run-scope'), choices = runnableScope();
    const choice = choices.find(option => option.key === preferred && option.names.length);
    const markup = '<option value="" disabled>请选择测试范围</option>' + choices.map(option =>
      `<option value="${option.key}" ${option.names.length ? '' : 'disabled'}>${option.label} · ${option.names.length} 张</option>`).join('');
    if (markup !== runScopeMarkup) {
      select.innerHTML = markup; runScopeMarkup = markup;
    }
    select.value = choice?.key || '';
    const confirm = $('#sample-run-confirm');
    confirm.disabled = running || !choice;
    confirm.textContent = choice ? `运行${choice.confirmation} ${choice.names.length} 张` : '运行测试';
  }

  function openRunPicker(trigger, preferred = selected.size ? 'selected' : '') {
    if (running || trigger.disabled) return;
    if (runPickerTrigger === trigger) { closeRunPicker(true); return; }
    closeRunPicker();
    $('#sample-selection-more').open = false;
    runPickerTrigger = trigger;
    trigger.setAttribute('aria-expanded', 'true');
    $('#sample-run-picker').hidden = false;
    renderRunPicker(preferred);
    $('#sample-run-scope').focus();
  }

  function closeRunPicker(restoreFocus = false) {
    if (!runPickerTrigger) return;
    const trigger = runPickerTrigger;
    runPickerTrigger = null;
    executionMenu.close();
    $('#sample-run-picker').hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    if (restoreFocus) trigger.focus({preventScroll: true});
  }

  function renderCompanies() {
    const progressFor = sampleProgressIndex(items);
    const query = $('#sample-company-search').value.trim().toLocaleLowerCase();
    const rows = companies.filter(row => row.name !== '未分类' && row.name.toLocaleLowerCase().includes(query) && companyMarks.matches(row.name));
    const unclassified = {name: '未分类', count: items.filter(item => item.company === '未分类').length};
    const markup = [{name: '', count: items.length}, unclassified, ...rows].map((row, index) => {
      const progress = progressFor(row.name);
      const groups = requirementGroups[row.name] || [];
      const parent = companyRowMarkup(row, progress, company === row.name,
        {matched: groups.filter(group => group.key && group.has_standard).length}, expanded.has(row.name));
      const heading = index === 1 ? '<div class="sample-company-directory-heading"><span>公司目录</span><span>绿点 · 已测完</span></div>' : '';
      if (!row.name || row.name === '未分类' || !expanded.has(row.name)) return parent + heading;
      const ungrouped = groups.find(group => !group.key) || {key: '', name: '未归类', count: 0};
      const children = [ungrouped, ...groups.filter(group => group.key)];
      return parent + `<div class="sample-requirement-groups" aria-label="${escapeHtml(row.name)}的签章要求">${children.map(group =>
        requirementRowMarkup(row.name, group, company === row.name && requirement === group.key,
            progressFor(row.name, group.key)))
        .join('')}</div>`;
    }).join('') + (!rows.length ? '<p class="empty-state">没有符合条件的公司</p>' : '');
    if (markup !== companyMarkup) {
      const list = $('#sample-company-list'), scrollTop = list.scrollTop;
      const focused = environment.document.activeElement;
      const focusedCompany = list.contains(focused) ? focused.dataset.company : undefined;
      const focusedRequirement = focused?.dataset?.requirement;
      list.innerHTML = markup; companyMarkup = markup;
      if (focusedCompany !== undefined) $$('#sample-company-list [data-company]').find(button => button.dataset.company === focusedCompany
        && button.dataset.requirement === focusedRequirement)?.focus({preventScroll: true});
      list.scrollTop = scrollTop;
    }
    const shown = rows.length + (unclassified.count ? 1 : 0);
    $('#sample-company-count').textContent = `${shown === companies.length ? companies.length : `${shown} / ${companies.length}`} 家`;
    companyMarks.renderHeader(company);
  }

  function syncSelection() {
    executionMenu.render({value: executionMode, disabled: running});
    $('#sample-execution-note').textContent = executionModes[executionMode].note;
    for (const selector of ['#sample-run-company', '#sample-run-selected', '#sample-result-filters-run']) {
      $(selector).title = `测试方式：${executionModes[executionMode].label}`;
    }
    const available = visible().filter(item => item.status !== '测试中');
    $('#sample-select-page').checked = available.length > 0 && available.every(item => selected.has(item.filename));
    $('#sample-select-page').indeterminate = available.some(item => selected.has(item.filename)) && !$('#sample-select-page').checked;
    $('#sample-select-page').disabled = !available.length || running;
    $('#sample-run-selected').disabled = running || !selected.size;
    $('#sample-run-selected').textContent = selected.size ? `测试所选 ${selected.size} 张` : '测试所选';
    $('#sample-delete-selected').disabled = running || !selected.size;
    $('#sample-import-open').disabled = running;
    const classificationItems = selected.size ? items.filter(item => selected.has(item.filename))
      : sampleScope(items, {company, requirement: classificationRequirement});
    $('#sample-classify').disabled = running || !classificationItems.some(item => item.status === '已完成' && item.result_id);
    const classificationLabel = selected.size ? '所选' : !company ? '全部'
      : classificationRequirement === null ? '本公司全部' : '当前签章要求下的';
    $('#sample-classify').title = `按最新结果归类${classificationLabel}已完成样单，可更正已有分组`;
    $('#sample-clear-selection').textContent = `已选 ${selected.size} 张${selected.size ? ' · 清空' : ''}`;
    $('#sample-clear-selection').disabled = !selected.size;
    $('#sample-batch-actions').hidden = !selected.size;
    if (!selected.size) $('#sample-selection-more').open = false;
    $('#sample-run-company').title = '选择测试范围和测试方式';
    runProgress.render({submitting: submittingTests, hasRunnable: !running && companyItems().some(item => item.status !== '测试中')});
    $('#sample-result-filters-run').disabled = running || !scope().some(item => item.status !== '测试中');
    if (running) closeRunPicker();
    else renderRunPicker();
    $$('#sample-grid [data-sample-select]').forEach(input => {
      input.checked = selected.has(input.closest('[data-filename]').dataset.filename);
      input.closest('.sample-card').classList.toggle('is-selected', input.checked);
    });
    $$('#sample-grid [data-sample-run]').forEach(button => {
      const item = items.find(row => row.filename === button.closest('[data-filename]').dataset.filename);
      button.disabled = running || item.status === '测试中';
      button.title = `测试方式：${executionModes[executionMode].label}`;
    });
  }

  function render({deferImages = false} = {}) {
    const rows = scope(), pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
    const names = new Set(rows.map(item => item.filename));
    selected = new Set([...selected].filter(name => names.has(name)));
    if (page > pages || (pages === 1 && pageEditing)) {
      page = Math.min(page, pages);
      resetPageInput();
    }
    $('#sample-company-title').textContent = company || '全部样单';
    const groupLabel = requirement === null ? '' : requirementGroups[company]?.find(group => group.key === requirement)?.name || '未归类';
    $('#sample-library-summary').textContent = `${requirement !== null ? `当前分组 ${groupItems().length} 张 · ` : ''}${company ? `本公司 ${companyItems().length} 张` : `共 ${items.length} 张样单`} · ${sampleCompanyProgress(groupItems()).label}`;
    $('#sample-requirement-title').textContent = groupLabel || (company === '未分类' ? '未归类' : '本公司全部样单');
    $('#sample-requirement-title').title = $('#sample-requirement-title').textContent;
    $('#sample-classify').hidden = false;
    $('#sample-grid').dataset.view = view;
    $('#sample-grid').setAttribute('aria-label', view === 'grid' ? '样单卡片' : '样单列表');
    $$('[data-sample-view]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.sampleView === view)));
    const markup = visible().map(item => sampleCard(item, selected.has(item.filename), resultFilters.evidence(item))).join('') ||
      `<div class="empty-state">${items.length ? '当前条件下没有样单，请调整搜索或筛选。' : '暂无样单，点击右上角「导入样单」添加图片。'}</div>`;
    // Polling must not replace focused controls just because selection changed.
    const renderKey = JSON.stringify([visible(), resultFilters.current()]) + Boolean(items.length);
    if (renderKey !== lastRender) {
      replaceDanzhengtongMarkup($('#sample-grid'), markup); lastRender = renderKey;
      thumbnails.replace($$('#sample-grid img[data-sample-src]'), {defer: deferImages});
      thumbnailsCleared = false;
    } else if (thumbnailsCleared) {
      // Returning to this page can restore images without replacing focused controls.
      thumbnails.replace($$('#sample-grid img[data-sample-src]'), {defer: deferImages});
      thumbnailsCleared = false;
    }
    $('#sample-page-info').textContent = rows.length ? `显示 ${(page - 1) * PAGE_SIZE + 1}–${Math.min(page * PAGE_SIZE, rows.length)}，共 ${rows.length} 张` : '共 0 张';
    if (rows.length !== groupItems().length) $('#sample-page-info').textContent += `（筛选前 ${groupItems().length} 张）`;
    resultFilters.render(rows.length, groupItems().length, running, Boolean(status || $('#sample-search').value.trim()));
    $('#sample-page-number').textContent = `${page} / ${pages}`;
    $('#sample-page-total').textContent = `/ ${pages}`;
    if (!pageEditing) $('#sample-page-input').value = String(page);
    $('#sample-page-input').disabled = $('#sample-page-submit').disabled = pages === 1;
    $('#sample-prev').disabled = page <= 1;
    $('#sample-next').disabled = page >= pages;
    const statusRows = sampleScope(items, {company, requirement, search: $('#sample-search').value,
      resultFilters: resultFilters.current()});
    $$('[data-sample-status]').forEach(button => {
      const active = button.dataset.sampleStatus === status;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
      const count = button.dataset.sampleStatus ? statusRows.filter(item => item.status === button.dataset.sampleStatus).length : statusRows.length;
      button.innerHTML = `${button.dataset.sampleStatus || '全部'} <span class="sample-status-count">${count}</span>`;
    });
    syncSelection();
    highlightReturnedSample();
  }

  function load(force = false, {conditional = false} = {}) {
    return dataSession.load({force, conditional});
  }

  function poll() {
    return dataSession.poll();
  }

  function acceptSnapshot(data) {
    items = data.items; companies = data.companies;
    runProgress.discover(items);
    resultFilters.updateSources(data.filter_seal_sources, data.filter_date_sources, data.filter_signature_sources);
    requirementGroups = data.requirement_groups || {};
    companyMarks.update(data);
    if (company && company !== '未分类' && !companies.some(row => row.name === company)) { company = ''; requirement = null; classificationRequirement = null; }
    if (requirement && !requirementGroups[company]?.some(group => group.key === requirement)) {
      requirement = ''; classificationRequirement = '';
    }
    selected = new Set([...selected].filter(name => items.some(item => item.filename === name && item.status !== '测试中')));
    renderCompanies();
    render();
  }

  async function classify() {
    if (running) return;
    running = true; syncSelection();
    $('#sample-classify').textContent = '归类中…';
    const targetCompany = company;
    const classificationScope = {requirement: selected.size ? null : classificationRequirement,
      ...(selected.size ? {filenames: [...selected]} : {})};
    try {
      const data = !targetCompany || targetCompany === '未分类'
        ? await services.samples.classify({company: targetCompany, ...classificationScope})
        : await services.samples.classifyRequirements(targetCompany, classificationScope);
      selected.clear();
      await load(true);
      toast(`已归类 ${data.classified.length} 张 · 检查 ${data.processed ?? data.classified.length} 张已完成样单 · 新建 ${data.created_companies?.length || 0} 家公司、${data.created_groups?.length || 0} 个签章要求${data.skipped ? ` · 跳过 ${data.skipped} 张未完成样单` : ''}`, 'success');
    } catch (error) { toast(error.message, 'danger'); }
    finally {
      running = false;
      $('#sample-classify').textContent = '自动归类';
      syncSelection();
    }
  }

  async function run(names) {
    if (running) { toast('正在提交测试，请稍候再操作'); return false; }
    if (!names.length) return false;
    const mode = executionMode;
    const runCompany = company;
    running = true; submittingTests = true; syncSelection();
    try {
      await flushSettings();
      const data = await services.samples.run(names, mode);
      submittingTests = false;
      runProgress.start(data.task_id, data.accepted.length, runCompany);
      items = dataSession.markAccepted(data.accepted, mode).items;
      for (const filename of data.accepted) selected.delete(filename);
      renderCompanies();
      render();
      toast(data.accepted.length ? `已开始 ${data.accepted.length} 张样单测试 · ${executionModes[mode].label}${data.skipped.length ? `，${data.skipped.length} 张已在测试中` : ''}` : '所选样单已在测试中', 'success');
      await load(true);
      return data.accepted.length > 0;
    } catch (error) { toast(error.message, 'danger'); return false; }
    finally { running = false; submittingTests = false; syncSelection(); }
  }

  async function refreshHistory() {
    const dialog = $('#sample-history-dialog'), body = $('#sample-history-body');
    if (historyLoading || !dialog.open) return;
    historyLoading = true;
    try {
      const rows = await services.samples.history();
      if (!dialog.open) return;
      historyRows = rows;
      const states = {queued: '等待测试', running: '测试中', succeeded: '已完成', failed: '运行失败', cancelled: '已取消'};
      const markup = rows.map(row => `<div class="sample-history-row"><div><strong>${escapeHtml(row.filename)}</strong><small>${executionModes[row.execution_mode] ? executionModes[row.execution_mode].label + ' · ' : ''}${escapeHtml(row.created_at)}${row.error_message ? ` · ${escapeHtml(row.error_message)}` : ''}</small></div><span>${states[row.status] || '未测试'}</span><button type="button" class="text-button" data-history-result="${row.result_id || ''}" ${row.result_id ? '' : 'disabled'}>测试结果</button></div>`).join('') || '<p class="empty-state">暂无测试记录</p>';
      if (markup !== historyMarkup) { body.innerHTML = markup; historyMarkup = markup; }
    } catch (error) {
      historyMarkup = '';
      body.innerHTML = `<p role="alert">${escapeHtml(error.message)}</p>`;
    } finally { historyLoading = false; }
  }

  async function showHistory() {
    const dialog = $('#sample-history-dialog');
    historyMarkup = '';
    $('#sample-history-body').innerHTML = '<p>正在加载测试记录…</p>';
    if (!dialog.open) dialog.showModal();
    await refreshHistory();
  }

  function initialize() {
    try { if (environment.window.localStorage?.getItem(VIEW_STORAGE_KEY) === 'list') view = 'list'; } catch {}
    try {
      const saved = environment.window.localStorage?.getItem(MODE_STORAGE_KEY);
      if (Object.hasOwn(executionModes, saved)) executionMode = saved;
    } catch {}
    runProgress.initialize();
    executionMenu.initialize();
    executionMenu.render({value: executionMode, disabled: false});
    resultFilters.initialize();
    statistics.initialize();
    companyMarks.initialize();
    library.initialize();
    const renderFromTop = () => {
      listIntent++; closeRunPicker(); resetPageInput();
      render({deferImages: true}); $('#sample-grid').scrollTop = 0;
    };
    $$('[data-sample-view]').forEach(button => button.addEventListener('click', () => {
      view = button.dataset.sampleView;
      try { environment.window.localStorage?.setItem(VIEW_STORAGE_KEY, view); } catch {}
      renderFromTop();
    }));
    $('#sample-company-search').addEventListener('input', renderCompanies);
    $('#sample-company-list').addEventListener('click', event => {
      const button = event.target.closest('[data-company]');
      if (!button) return;
      const nextCompany = button.dataset.company;
      const isGroup = button.dataset.requirement !== undefined;
      if (isGroup) {
        requirement = button.dataset.requirement;
        classificationRequirement = requirement;
      } else if (nextCompany && nextCompany !== '未分类') {
        if (expanded.has(nextCompany)) expanded.delete(nextCompany);
        else expanded.add(nextCompany);
        requirement = null;
        classificationRequirement = null;
      } else { requirement = null; classificationRequirement = null; }
      company = nextCompany; page = 1; selected.clear();
      runProgress.discover(items);
      renderCompanies(); renderFromTop();
      runProgress.refresh();
    });
    $('#sample-search').addEventListener('input', () => { page = 1; renderFromTop(); });
    $$('[data-sample-status]').forEach(button => button.addEventListener('click', () => {
      status = button.dataset.sampleStatus; page = 1; renderFromTop();
    }));
    $('#sample-prev').addEventListener('click', () => { page--; renderFromTop(); });
    $('#sample-next').addEventListener('click', () => { page++; renderFromTop(); });
    const pageInput = $('#sample-page-input');
    pageInput.addEventListener('input', () => {
      listIntent++;
      resetPageInput(); pageEditing = true;
    });
    $('#sample-page-jump').addEventListener('submit', event => {
      event.preventDefault();
      const value = pageInput.value.trim(), target = Number(value);
      const pages = Math.max(1, Math.ceil(scope().length / PAGE_SIZE));
      if (!/^\d+$/.test(value) || target < 1 || target > pages) {
        pageInput.setAttribute('aria-invalid', 'true');
        $('#sample-page-error').textContent = `请输入 1 到 ${pages} 之间的整数页码。`;
        pageInput.focus();
        return;
      }
      page = target; renderFromTop();
    });
    $('#sample-clear-selection').addEventListener('click', () => { selected.clear(); syncSelection(); });
    $('#sample-select-page').addEventListener('change', event => {
      visible().filter(item => item.status !== '测试中').forEach(item =>
        event.target.checked ? selected.add(item.filename) : selected.delete(item.filename));
      syncSelection();
    });
    $('#sample-grid').addEventListener('change', event => {
      if (!event.target.matches('[data-sample-select]')) return;
      const name = event.target.closest('[data-filename]').dataset.filename;
      event.target.checked ? selected.add(name) : selected.delete(name); syncSelection();
    });
    $('#sample-grid').addEventListener('click', async event => {
      const card = event.target.closest('[data-filename]');
      if (!card) return;
      const item = items.find(row => row.filename === card.dataset.filename);
      try {
        const retry = event.target.closest('[data-sample-dzt-retry]');
        if (retry) {
          if (retry.disabled || running) return;
          retry.disabled = true;
          try {
            await services.samples.retryDanzhengtong(item.job_id, item.danzhengtong.id, retry.dataset.sampleDztRetry);
            toast('已安排单证通单项重试。', 'success');
            await load(true);
          } finally { if (retry.isConnected) retry.disabled = false; }
        }
        else if (event.target.closest('[data-sample-dzt-query]')) {
          const button = event.target.closest('[data-sample-dzt-query]');
          if (button.disabled) return;
          button.disabled = true;
          try { await services.samples.queryDanzhengtong([item.job_id]); toast('已安排查询单证通原请求。', 'success'); await load(true); }
          finally { if (button.isConnected) button.disabled = false; }
        }
        else if (event.target.closest('[data-sample-run]')) await run([item.filename]);
        else if (event.target.closest('[data-sample-result]')) await openResult(item.result_id, {browseIds: browseIds(), sampleBrowseContext: browseContext()});
        else if (event.target.closest('[data-sample-preview]')) {
          if (item.result_id) await openResult(item.result_id, {preview: true, browseIds: browseIds(), sampleBrowseContext: browseContext()});
          else openOriginal({filename: item.filename, sample_center: true, preview_url: sampleImageUrl(item.filename)}, event.target.closest('button'));
        }
      } catch (error) { toast(error.message, 'danger'); }
    });
    $('#sample-run-selected').addEventListener('click', () => openRunPicker($('#sample-run-selected'), 'selected'));
    $('#sample-result-filters-run').addEventListener('click', () => openRunPicker($('#sample-result-filters-run'), 'filtered'));
    $('#sample-run-company').addEventListener('click', () => openRunPicker($('#sample-run-company')));
    const runScope = $('#sample-run-scope'), runPicker = $('#sample-run-picker');
    runScope.addEventListener('change', () => renderRunPicker());
    $('#sample-run-confirm').addEventListener('click', async () => {
      if (running || !runPickerTrigger) return;
      const choice = runnableScope().find(option => option.key === runScope.value);
      if (!choice?.names.length) return;
      closeRunPicker(true);
      await run(choice.names);
    });
    environment.document.addEventListener?.('keydown', event => {
      if (runPickerTrigger && event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault(); closeRunPicker(true);
      }
    });
    environment.document.addEventListener?.('click', event => {
      if (runPickerTrigger && !runPicker.contains(event.target)
          && !event.target.closest?.('#sample-run-company, #sample-run-selected, #sample-result-filters-run')) closeRunPicker();
      const more = $('#sample-selection-more');
      if (more.open && !more.contains(event.target) && !event.target.closest?.('.retry-confirm-dialog')) more.open = false;
    });
    $('#sample-stop-run').addEventListener('click', async () => {
      try {
        const progress = await runProgress.stop();
        if (progress) {
          toast('本次样单运行已结束', 'success');
          await load(true);
        }
      } catch (error) { toast(error.message, 'danger'); }
    });
    $('#sample-classify').addEventListener('click', classify);
    $('#sample-history-open').addEventListener('click', showHistory);
    $('#sample-statistics-open').addEventListener('click', () => statistics.show({company, companies}));
    $('#sample-history-refresh').addEventListener('click', refreshHistory);
    $('#sample-history-body').addEventListener('click', async event => {
      const button = event.target.closest('[data-history-result]');
      if (!button?.dataset.historyResult) return;
      $('#sample-history-dialog').close();
      try {
        await openResult(Number(button.dataset.historyResult), {
          browseIds: historyRows.filter(row => row.result_id).map(row => row.result_id),
        });
      } catch (error) { toast(error.message, 'danger'); }
    });
    environment.window.addEventListener('hashchange', () => {
      closeRunPicker();
      $('#sample-selection-more').open = false;
      thumbnails.clear(); thumbnailsCleared = true;
      $('#sample-history-dialog').close();
    });
  }
  return {initialize, load, poll, run, restoreBrowsePosition};
}
