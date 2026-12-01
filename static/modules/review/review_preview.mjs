export function createReviewPreview({environment, ui, createImage = () => new environment.window.Image()}) {
  const {$, $$} = ui;
  let current = null, request = 0, pending = null;
  let outgoing = null;
  let focusAnimations = [];

  function cancel() {
    request++;
    outgoing?.remove(); outgoing = null;
    current?.image?.classList.remove('review-next-image');
    focusAnimations.forEach(animation => animation?.cancel());
    focusAnimations = [];
    if (pending) {
      pending.onload = null;
      pending.onerror = null;
      pending.removeAttribute?.('src');
      pending = null;
    }
  }

  function attach(content, {retry, fallback, afterSave = false}) {
    cancel();
    current = {
      image: $('[data-preview]', content), viewport: $('[data-image-viewport]', content),
      feedback: $('[data-image-empty]', content), message: $('[data-image-message]', content),
      detail: $('[data-image-detail]', content), caption: $('[data-image-caption]', content),
      retry: $('[data-image-retry]', content), fallback: $('[data-image-fallback]', content),
      zoomControls: $$('[data-zoom]', content),
      fadeFirstImage: afterSave,
    };
    current.retry.addEventListener('click', retry);
    current.fallback.addEventListener('click', fallback);
  }

  function show(source, {caption = '', alt = '', canFallback = false, retry = false, focusTarget, preserveView = false,
    transition, onReady} = {}) {
    cancel();
    if (!current) return;
    const token = request, nodes = current;
    const render = (state, message, detail = '') => {
      nodes.viewport.dataset.imageState = state;
      nodes.viewport.setAttribute('aria-busy', String(state === 'loading'));
      nodes.image.classList.toggle('hidden', state !== 'ready');
      nodes.feedback.classList.toggle('hidden', state === 'ready');
      nodes.message.textContent = message;
      nodes.detail.textContent = detail;
      nodes.retry.classList.toggle('hidden', state !== 'error');
      nodes.fallback.classList.toggle('hidden', state !== 'error' || !canFallback);
      nodes.zoomControls.forEach(button => button.disabled = state !== 'ready');
    };
    const comparing = Boolean(source && preserveView && nodes.viewport.dataset.imageState === 'ready');
    const holding = comparing || Boolean(transition && source && nodes.viewport.dataset.imageState === 'ready');
    if (!holding) {
      nodes.caption.textContent = caption;
      nodes.image.removeAttribute('src');
    }
    if (!source) {
      render('empty', '没有可用的预览图片', '可根据已识别信息继续核对，或稍后重新识别。');
      return;
    }
    if (holding) nodes.viewport.setAttribute('aria-busy', 'true');
    else render('loading', `正在加载${source.label}…`, '图片加载完成后即可拖动查看与缩放。');
    const loader = pending = createImage();
    const loadUrl = value => {
      if (!retry) return value;
      const [path, fragment] = value.split('#', 2);
      return `${path}${path.includes('?') ? '&' : '?'}_preview_retry=${Date.now()}-${token}${fragment ? `#${fragment}` : ''}`;
    };
    let url = loadUrl(source.url), fallback = source.fallbackUrl;
    const reveal = success => {
      if (token !== request || nodes !== current) return;
      nodes.caption.textContent = caption;
      if (success) {
        const reduced = environment.window?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
        if (comparing && !reduced && nodes.image.getAttribute?.('src') !== url) {
          const previous = nodes.image.cloneNode?.(false);
          if (previous) {
            outgoing = previous;
            previous.removeAttribute('data-preview');
            previous.setAttribute('aria-hidden', 'true');
            previous.classList.add('review-comparison-before');
            const {offsetLeft, offsetTop, offsetWidth, offsetHeight} = nodes.image;
            Object.assign(previous.style, {left: `${offsetLeft}px`, top: `${offsetTop}px`, width: `${offsetWidth}px`, height: `${offsetHeight}px`});
            nodes.viewport.append(previous);
            const remove = () => {
              previous.remove();
              if (outgoing === previous) outgoing = null;
            };
            previous.addEventListener('animationend', remove, {once: true});
            previous.addEventListener('animationcancel', remove, {once: true});
          }
        }
        nodes.image.src = url;
        nodes.image.alt = alt;
        render('ready', '');
        if (nodes.fadeFirstImage) {
          nodes.fadeFirstImage = false;
          nodes.image.classList.add('review-next-image');
        }
        if (focusTarget?.classList.contains('review-focus-target') && !reduced) {
          const halo = [
            {boxShadow: 'inset 0 0 0 2px var(--archive-accent, #b19670), 0 0 0 2px var(--archive-accent, #b19670)'},
            {boxShadow: 'inset 0 0 0 2px transparent, 0 0 0 2px transparent'},
          ];
          focusAnimations = [nodes.viewport, focusTarget].map(node => node.animate?.(halo, {duration: 600, easing: 'ease-out'}));
        }
        onReady?.();
      } else {
        render('error', `${source.label}加载失败`, canFallback
          ? '可以重新加载，或先查看整页回单继续核对。'
          : '可以重新加载，或从上方切换其他图片。');
      }
    };
    const complete = success => {
      if (token !== request || nodes !== current) return;
      loader.onload = null;
      loader.onerror = null;
      pending = null;
      if (transition && holding) transition(() => reveal(success), success);
      else reveal(success);
    };
    const unableToLoad = () => {
      if (token !== request || nodes !== current) return;
      if (!fallback) { complete(false); return; }
      url = loadUrl(fallback);
      fallback = '';
      loader.src = url;
    };
    loader.onload = () => loader.naturalWidth > 0 ? complete(true) : unableToLoad();
    loader.onerror = unableToLoad;
    loader.src = url;
  }

  return {attach, show, cancel};
}
