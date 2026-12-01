import {createPageComparison} from './page_comparison.mjs';

const MIN_ZOOM = .5, MAX_ZOOM = 4;
const VIEW_MOTION_MS = 220;
const STORAGE_KEY = 'receipt-review-preview-width';
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

function imageFrame(image) {
  if (image.classList.contains('hidden') || !image.naturalWidth || !image.clientWidth || !image.clientHeight) return null;
  return {left: image.offsetLeft + image.clientLeft, top: image.offsetTop + image.clientTop,
    width: image.clientWidth, height: image.clientHeight};
}

function boxRect(frame, box) {
  if (!frame) return null;
  return {left: frame.left + box[0] * frame.width, top: frame.top + box[1] * frame.height,
    width: box[2] * frame.width, height: box[3] * frame.height};
}

function positionBox(element, frame, box) {
  const rect = boxRect(frame, box);
  element.hidden = !rect;
  if (rect) Object.assign(element.style, {left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px`});
}

function flashRegion(button) {
  button.classList.add('is-region-recent');
  button.addEventListener('animationend', () => button.classList.remove('is-region-recent'), {once: true});
}

export function createReviewImage({environment, ui, reviewState}) {
  const {$, $$} = ui;
  const {window} = environment;
  let current = null;
  let clearMarker = null, viewMotion = null, pageLayers = null, pageFocus = null;
  const reducedMotion = () => window?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;

  function stopViewMotion() {
    if (viewMotion?.frame != null) window?.cancelAnimationFrame?.(viewMotion.frame);
    viewMotion = null;
  }

  function clearLocation() {
    stopViewMotion();
    clearMarker?.();
    clearMarker = null;
  }

  function setZoom(value) {
    reviewState.reviewZoom = value;
    current.image.style.width = `${value * 100}%`;
    current.label.textContent = `${Math.round(value * 100)}%`;
    pageLayers?.update();
  }

  function zoom(action, point) {
    if (!current || current.image.classList.contains('hidden')) return;
    stopViewMotion();
    const {viewport, image} = current;
    const before = reviewState.reviewZoom || 1;
    const next = action === 'fit' ? 1 : typeof action === 'number' ? clamp(action, MIN_ZOOM, MAX_ZOOM)
      : clamp(before + (action === 'in' ? .25 : -.25), MIN_ZOOM, MAX_ZOOM);
    const bounds = viewport.getBoundingClientRect();
    const imageBounds = image.getBoundingClientRect();
    const x = point?.x ?? bounds.left + viewport.clientWidth / 2;
    const y = point?.y ?? bounds.top + viewport.clientHeight / 2;
    // Preserve the image coordinate under the cursor (or viewport center).
    const imageX = x - imageBounds.left, imageY = y - imageBounds.top;
    setZoom(next);
    if (action === 'fit') viewport.scrollTo(0, 0);
    else {
      const resized = image.getBoundingClientRect();
      const scale = next / before;
      viewport.scrollLeft += resized.left + imageX * scale - x;
      viewport.scrollTop += resized.top + imageY * scale - y;
    }
  }

  function reset({preserveView = false} = {}) {
    clearLocation();
    clearPageLayers();
    if (!current) return;
    current.cancelPan?.();
    if (preserveView) return;
    setZoom(1);
    current.viewport.scrollTo(0, 0);
  }

  function captureView() {
    const {viewport} = current;
    return {zoom: reviewState.reviewZoom || 1, left: viewport.scrollLeft, top: viewport.scrollTop,
      comparisonPosition: pageLayers?.comparisonPosition()};
  }

  function animateView(move, finish) {
    stopViewMotion();
    if (!window?.requestAnimationFrame || reducedMotion()) {
      move(1);
      finish?.();
      return;
    }
    const motion = viewMotion = {frame: null};
    let start;
    const frame = time => {
      if (viewMotion !== motion) return;
      start ??= time;
      const progress = Math.min(1, (time - start) / VIEW_MOTION_MS);
      move(1 - (1 - progress) ** 3);
      if (progress < 1) motion.frame = window.requestAnimationFrame(frame);
      else { viewMotion = null; finish?.(); }
    };
    motion.frame = window.requestAnimationFrame(frame);
  }

  function centerRegion(box, updateMarker) {
    const {viewport, image} = current;
    const rect = boxRect(imageFrame(image), box);
    if (!rect || !viewport.clientWidth || !viewport.clientHeight) return;
    const zoom = reviewState.reviewZoom || 1;
    const scale = Math.min((viewport.clientWidth - 36) / rect.width, (viewport.clientHeight - 36) / rect.height);
    const nextZoom = clamp(zoom * scale, Math.min(1, zoom), MAX_ZOOM);
    const startX = rect.left + rect.width / 2 - viewport.scrollLeft;
    const startY = rect.top + rect.height / 2 - viewport.scrollTop;
    animateView(eased => {
      setZoom(zoom + (nextZoom - zoom) * eased);
      updateMarker?.();
      const positioned = boxRect(imageFrame(image), box);
      if (!positioned) return;
      // Interpolate the box center in the viewport, where its path is independent of zoom.
      const x = startX + (viewport.clientWidth / 2 - startX) * eased;
      const y = startY + (viewport.clientHeight / 2 - startY) * eased;
      viewport.scrollLeft = Math.max(0, positioned.left + positioned.width / 2 - x);
      viewport.scrollTop = Math.max(0, positioned.top + positioned.height / 2 - y);
    });
  }

  function focusPageRegion(region, button) {
    const {viewport, restoreButton} = current;
    if (button.hidden || !viewport.clientWidth || !viewport.clientHeight) return;
    pageFocus ??= {view: captureView(), button};
    if (restoreButton) restoreButton.hidden = false;
    centerRegion(region.box);
    if (!reducedMotion() && !button.classList.contains('is-region-recent')) flashRegion(button);
  }

  function clearPageFocus() {
    pageFocus = null;
    if (current?.restoreButton) current.restoreButton.hidden = true;
  }

  function restorePageView() {
    if (!pageFocus) return false;
    const {view, button} = pageFocus;
    const {viewport, restoreButton} = current;
    const before = captureView();
    pageLayers?.setComparisonPosition(view.comparisonPosition ?? 1);
    animateView(eased => {
      setZoom(before.zoom * (1 - eased) + view.zoom * eased);
      viewport.scrollTo(before.left * (1 - eased) + view.left * eased, before.top * (1 - eased) + view.top * eased);
    }, () => {
      if (restoreButton && environment.document.activeElement === restoreButton) button.focus({preventScroll: true});
      clearPageFocus();
      viewport.scrollTo(view.left, view.top);
    });
    return true;
  }

  function locate(box, label) {
    if (!current) return;
    clearLocation();
    const {viewport, image} = current;
    const marker = environment.document.createElement('div');
    marker.className = 'region-location-marker';
    marker.setAttribute('role', 'img');
    marker.setAttribute('aria-label', `${label}所在位置`);
    marker.hidden = true;
    viewport.append(marker);

    const positionMarker = () => positionBox(marker, imageFrame(image), box);

    let started = false;
    function update() {
      if (clearMarker !== cleanup) return;
      positionMarker();
      if (marker.hidden || started || !viewport.clientWidth || !viewport.clientHeight) return;
      started = true;
      centerRegion(box, positionMarker);
    }
    const observer = window?.ResizeObserver ? new window.ResizeObserver(update) : null;
    const cleanup = () => { image.removeEventListener('load', update); observer?.disconnect(); marker.remove(); };
    clearMarker = cleanup;
    image.addEventListener('load', update);
    observer?.observe(image);
    update();
  }

  function clearPageLayers() {
    clearPageFocus();
    pageLayers?.clear();
    pageLayers = null;
  }

  function showPageLayers(regions, {onHover} = {}) {
    if (!current) return;
    clearPageLayers();
    const {viewport, image, uploadLink} = current, {document} = environment;
    let hovered = null, focused = null, linked = null;
    function updateLink() {
      const region = hovered || focused;
      if (region === linked) return;
      linked = region;
      onHover?.(linked);
    }
    const buttons = regions.map(region => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'review-page-region';
      button.dataset.pageControl = '';
      button.dataset.regionGroup = region.group;
      if (region.color === 'blue') button.dataset.regionColor = 'blue';
      button.title = `定位${region.label}`;
      button.setAttribute('aria-label', button.title);
      button.hidden = true;
      button.addEventListener('click', () => focusPageRegion(region, button));
      if (region.group === 'seal' && onHover) {
        button.addEventListener('pointerenter', event => {
          if (event.pointerType !== 'touch') { hovered = region; updateLink(); }
        });
        button.addEventListener('pointerleave', () => { if (hovered === region) { hovered = null; updateLink(); } });
        button.addEventListener('focus', () => { focused = region; updateLink(); });
        button.addEventListener('blur', () => { if (focused === region) { focused = null; updateLink(); } });
      }
      viewport.append(button);
      return button;
    });
    let comparison = null;
    function update() {
      if (pageLayers?.update !== update) return;
      const frame = imageFrame(image);
      buttons.forEach((button, index) => positionBox(button, frame, regions[index].box));
      comparison?.update(frame);
    }
    const observer = window?.ResizeObserver ? new window.ResizeObserver(update) : null;
    pageLayers = {update, comparisonPosition: () => comparison?.position(),
      setComparisonPosition: position => comparison?.setPosition(position), setComparison(source) {
      comparison?.clear();
      comparison = createPageComparison({document, viewport, original: image, ...source,
        onAvailable(available) {
          if (!uploadLink) return;
          uploadLink.hidden = !available;
          if (available) uploadLink.href = source.url;
          else uploadLink.removeAttribute('href');
        }});
      update();
    }, clear() {
      image.removeEventListener('load', update);
      observer?.disconnect();
      if (linked) onHover?.(null);
      buttons.forEach(button => button.remove());
      comparison?.clear();
    }};
    image.addEventListener('load', update);
    observer?.observe(image);
    observer?.observe(viewport);
    update();
  }

  function attach(content) {
    clearLocation();
    clearPageLayers();
    current?.cancelPan?.();
    const viewport = $('[data-image-viewport]', content), image = $('[data-preview]', content);
    const restoreButton = $('[data-page-restore]', content);
    current = {viewport, image, label: $('[data-zoom-label]', content), uploadLink: $('[data-page-upload]', content), restoreButton};
    restoreButton?.addEventListener('click', restorePageView);
    image.draggable = false;
    image.addEventListener('dragstart', event => event.preventDefault());
    viewport.addEventListener('wheel', event => {
      stopViewMotion();
      if ((!event.ctrlKey && !event.metaKey) || image.classList.contains('hidden')) return;
      event.preventDefault();
      zoom((reviewState.reviewZoom || 1) * Math.exp(-event.deltaY * .002), {x: event.clientX, y: event.clientY});
    }, {passive: false});
    let drag = null;
    viewport.addEventListener('pointerdown', event => {
      stopViewMotion();
      if (event.button !== 0 || event.pointerType === 'touch' || image.classList.contains('hidden')
        || event.target?.closest?.('[data-page-control]')) return;
      drag = {id: event.pointerId, x: event.clientX, y: event.clientY, left: viewport.scrollLeft, top: viewport.scrollTop};
      viewport.setPointerCapture(event.pointerId);
      viewport.classList.add('is-dragging');
      event.preventDefault();
    });
    viewport.addEventListener('pointermove', event => {
      if (!drag || event.pointerId !== drag.id) return;
      viewport.scrollLeft = drag.left - (event.clientX - drag.x);
      viewport.scrollTop = drag.top - (event.clientY - drag.y);
    });
    const cancelPan = () => {
      if (!drag) return;
      const pointerId = drag.id;
      drag = null;
      viewport.classList.remove('is-dragging');
      if (viewport.hasPointerCapture(pointerId)) viewport.releasePointerCapture(pointerId);
    };
    current.cancelPan = cancelPan;
    const stopDrag = event => { if (drag?.id === event.pointerId) cancelPan(); };
    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(type => viewport.addEventListener(type, stopDrag));
    $$('[data-zoom]', content).forEach(button => button.addEventListener('click', () => zoom(button.dataset.zoom)));
    setupDivider($('[data-review-divider]', content));
  }

  function setupDivider(divider) {
    if (!divider) return;
    const layout = divider.parentElement;
    divider.setAttribute('aria-valuemin', '32');
    divider.setAttribute('aria-valuemax', '64');
    let proportion = 48, drag = null;
    try {
      const saved = Number(environment.localStorage.getItem(STORAGE_KEY));
      if (saved >= 32 && saved <= 64) proportion = saved;
    } catch (_) { /* Storage may be unavailable in a private browser. */ }
    function render(save = false) {
      layout.style?.setProperty('--review-preview-width', `${proportion}%`);
      divider.setAttribute('aria-valuenow', String(Math.round(proportion)));
      divider.setAttribute('aria-valuetext', `图片占 ${Math.round(proportion)}%`);
      if (save) { try { environment.localStorage.setItem(STORAGE_KEY, String(proportion)); } catch (_) {} }
    }
    render();
    divider.addEventListener('pointerdown', event => {
      if (event.button !== 0) return;
      drag = event.pointerId;
      divider.setPointerCapture(event.pointerId);
      divider.classList.add('is-dragging');
      event.preventDefault();
    });
    divider.addEventListener('pointermove', event => {
      if (drag !== event.pointerId) return;
      const bounds = layout.getBoundingClientRect();
      if (!bounds.width) return;
      proportion = clamp((event.clientX - bounds.left) / bounds.width * 100, 32, 64);
      render();
    });
    const stopDrag = event => {
      if (drag !== event.pointerId) return;
      drag = null;
      divider.classList.remove('is-dragging');
      if (divider.hasPointerCapture(event.pointerId)) divider.releasePointerCapture(event.pointerId);
      render(true);
    };
    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(type => divider.addEventListener(type, stopDrag));
    divider.addEventListener('keydown', event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home'].includes(event.key)) return;
      event.preventDefault();
      proportion = event.key === 'Home' ? 48 : clamp(proportion + (event.key === 'ArrowRight' ? 2 : -2), 32, 64);
      render(true);
    });
  }

  return {attach, reset, zoom, locate, clearLocation, showPageLayers, clearPageLayers, captureView, restorePageView,
    setPageComparison: source => pageLayers?.setComparison(source)};
}
