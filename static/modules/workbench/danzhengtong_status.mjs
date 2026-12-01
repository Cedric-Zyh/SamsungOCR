import {escapeHtml} from '../core/ui.mjs';

const pageStatuses = {
  queued: '待提交', uploading: '上传中', submitting: '提交中', waiting: '等待返回',
  received: '已返回', completed: '已返回', failed: '失败', unknown: '提交待确认',
};

export function danzhengtongPageLabel(page) {
  if (page.input_kind === 'signing_area') return '签收区（含日期）';
  return page.includes_date ? '整页（含日期）' : '整页';
}

export function danzhengtongBranchBadges(remote) {
  if (!remote || remote.status === 'cancelled') return '';
  const {page, stamps} = remote;
  const badge = (branch, label, tone, returned = 0) => {
    const tracking = remote.id ? ` data-dzt-branch="${escapeHtml(remote.id)}:${branch}" data-dzt-returned="${Number(returned)}"` : '';
    return `<span class="dzt-branch-status" data-tone="${tone}"${tracking}>${escapeHtml(label)}</span>`;
  };
  const badges = [];
  if (Object.hasOwn(pageStatuses, page?.status)) {
    const returned = page.status === 'received' || page.status === 'completed';
    const error = page.status === 'failed' || page.status === 'unknown';
    const state = page.timed_out ? '超时' : pageStatuses[page.status];
    badges.push(badge('page', `${danzhengtongPageLabel(page)} ${state}`, error ? 'attention' : returned ? 'returned' : '', Number(returned)));
  }
  if (stamps) {
    const {total, completed = 0, timed_out: timedOut = [], failed = 0, waiting, queued, submitting} = stamps;
    const states = [];
    if (completed) states.push(total === 1 ? '已返回' : `${completed}/${total} 已返回`);
    if (waiting) states.push(total === 1 ? '等待返回' : `${waiting} 枚等待返回`);
    if (queued) states.push(total === 1 ? '待提交' : `${queued} 枚待提交`);
    if (submitting) states.push(total === 1 ? '提交中' : `${submitting} 枚提交中`);
    if (timedOut.length) states.push(`第 ${timedOut.join('、')} 枚超时`);
    if (failed > timedOut.length) states.push(`${failed - timedOut.length} 枚失败`);
    if (stamps.unknown) states.push('提交待确认');
    if (stamps.preparation_failed) states.push('裁切失败');
    if (!states.length) states.push(!stamps.prepared ? '待准备' : total ? '状态待确认' : '无待识别印章');
    const attention = failed || timedOut.length || stamps.unknown || stamps.preparation_failed;
    badges.push(badge('seal', `印章 ${states.join('，')}`, attention ? 'attention' : completed === total && completed ? 'returned' : '', completed));
  }
  return badges.length ? `<p class="dzt-branch-statuses">单证通 ${badges.join('')}</p>` : '';
}

export function replaceDanzhengtongMarkup(container, markup) {
  const selector = '[data-dzt-branch]';
  const previous = new Map(Array.from(container.querySelectorAll?.(selector) || [], badge =>
    [badge.dataset.dztBranch, Number(badge.dataset.dztReturned)]));
  container.innerHTML = markup;
  if (!previous.size) return;
  for (const badge of container.querySelectorAll(selector)) {
    if (Number(badge.dataset.dztReturned) > previous.get(badge.dataset.dztBranch)) badge.classList.add('dzt-result-returned');
  }
}
