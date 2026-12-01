const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

function alignUpload(document, original, uploaded, layout, footerTop) {
  const width = original.naturalWidth, height = original.naturalHeight;
  const uploadWidth = uploaded.naturalWidth, uploadHeight = uploaded.naturalHeight;
  if (width !== uploadWidth) return null;
  const pieces = layout?.width === width && layout.height === height ? layout.pieces
    : footerTop > 0 && height - footerTop === uploadHeight ? [[0, footerTop, width, height, 0]] : null;
  if (!Array.isArray(pieces) || !pieces.length || pieces.length > 8
    || !pieces.every(part => {
      if (!Array.isArray(part) || part.length !== 5 || !part.every(Number.isInteger)) return false;
      const [left, top, right, bottom, inputTop] = part;
      return left >= 0 && top >= 0 && right <= width && bottom <= height && right > left && bottom > top
        && inputTop >= 0 && inputTop + bottom - top <= uploadHeight;
    })) return null;
  const image = document.createElement('canvas');
  const scale = Math.min(1, 4000 / width, 4000 / height);
  image.width = Math.round(width * scale);
  image.height = Math.round(height * scale);
  const paint = image.getContext?.('2d');
  if (!paint) return null;
  paint.fillStyle = '#fff';
  paint.fillRect(0, 0, image.width, image.height);
  for (const [left, top, right, bottom, inputTop] of pieces) {
    const w = right - left, h = bottom - top;
    paint.drawImage(uploaded, left, inputTop, w, h, left * scale, top * scale, w * scale, h * scale);
  }
  return image;
}

export function createPageComparison({document, viewport, original, url, label, cropped = false,
  layout, footerTop, initialPosition = 1, onAvailable}) {
  const processed = document.createElement('img');
  processed.className = cropped ? 'page-comparison-image is-cropped-upload' : 'page-comparison-image';
  processed.alt = '';
  processed.draggable = false;
  processed.hidden = true;
  const track = document.createElement('div');
  track.className = 'page-comparison-track';
  track.hidden = true;
  const offset = document.createElement('div');
  offset.className = 'page-comparison-offset';
  offset.setAttribute('aria-hidden', 'true');
  const divider = document.createElement('div');
  divider.className = 'page-comparison-divider';
  divider.dataset.pageControl = '';
  divider.title = `虚线上方为原图，下方为${label}。双击恢复原图`;
  divider.hidden = true;
  divider.tabIndex = 0;
  divider.setAttribute('role', 'slider');
  divider.setAttribute('aria-label', `整页原图与${label}对比`);
  divider.setAttribute('aria-orientation', 'vertical');
  divider.setAttribute('aria-valuemin', '0');
  divider.setAttribute('aria-valuemax', '100');
  const grip = document.createElement('span');
  grip.className = 'page-comparison-grip';
  grip.textContent = '拖动对比';
  grip.setAttribute('aria-hidden', 'true');
  const originalTag = document.createElement('span'), processedTag = document.createElement('span');
  originalTag.className = 'page-comparison-tag is-original';
  processedTag.className = 'page-comparison-tag is-processed';
  originalTag.textContent = '原图';
  processedTag.textContent = '实际上传';
  for (const tag of [originalTag, processedTag]) tag.setAttribute('aria-hidden', 'true');
  divider.append(grip, originalTag, processedTag);
  track.append(offset, divider);
  viewport.append(processed, track);

  let frame, position = initialPosition, drag = null, requested = false, aligned = null, triedAlignment = false;
  let layer = processed, available = false;
  function placeDivider() {
    track.hidden = divider.hidden = layer.hidden || !frame;
    if (track.hidden) return;
    const split = frame.height * position;
    const handleHeight = Math.min(frame.height, 24);
    // Sticky positioning clamps the handle to the scrollport during native
    // scrolling, without chasing the compositor with scroll callbacks.
    Object.assign(track.style, {left: `${frame.left}px`, top: `${frame.top}px`,
      width: `${frame.width}px`, height: `${frame.height}px`});
    offset.style.height = `${Math.max(0, split - handleHeight)}px`;
    divider.style.width = `${Math.min(frame.width, viewport.clientWidth)}px`;
    const top = Math.max(frame.top, viewport.scrollTop);
    const bottom = Math.min(frame.top + frame.height, viewport.scrollTop + viewport.clientHeight);
    originalTag.hidden = frame.top + split - top < 27;
    processedTag.hidden = bottom - (frame.top + split) < 27;
  }

  function render() {
    const ready = Boolean(frame && processed.naturalWidth && processed.naturalHeight
      && (cropped || original.naturalWidth === processed.naturalWidth && original.naturalHeight === processed.naturalHeight));
    if (ready && cropped && !triedAlignment) {
      triedAlignment = true;
      aligned = alignUpload(document, original, processed, layout, footerTop);
      if (aligned) {
        aligned.className = 'page-comparison-image';
        aligned.setAttribute('aria-hidden', 'true');
        viewport.append(aligned);
        layer = aligned;
      }
    }
    processed.hidden = !ready || Boolean(aligned);
    if (aligned) aligned.hidden = !ready;
    if (ready !== available) { available = ready; onAvailable?.(available); }
    if (ready) Object.assign(layer.style, {
      left: `${frame.left}px`, top: `${frame.top}px`, width: `${frame.width}px`, height: `${frame.height}px`,
      clipPath: `inset(${position * 100}% 0 0)`,
    });
    const percent = Math.round(position * 100);
    divider.setAttribute('aria-valuenow', String(percent));
    divider.setAttribute('aria-valuetext', `上方原图 ${percent}%，下方${label} ${100 - percent}%`);
    placeDivider();
  }
  function update(nextFrame) {
    frame = nextFrame;
    if (frame && !requested) { requested = true; processed.src = url; }
    render();
  }
  function setPosition(next) {
    position = clamp(next, 0, 1);
    render();
  }
  processed.addEventListener('load', render);
  const suppressSelection = event => event.preventDefault();
  divider.addEventListener('pointerdown', event => {
    if (event.button !== 0 || drag) return;
    event.preventDefault();
    drag = {pointer: event.pointerId, startY: event.clientY, moved: false};
    document.addEventListener?.('selectstart', suppressSelection);
    divider.setPointerCapture(drag.pointer);
    divider.focus({preventScroll: true});
  });
  divider.addEventListener('pointermove', event => {
    if (!drag || event.pointerId !== drag.pointer || !frame) return;
    event.preventDefault();
    if (!drag.moved && Math.abs(event.clientY - drag.startY) < 3) return;
    drag.moved = true;
    divider.classList.add('is-comparison-dragging');
    const viewY = event.clientY - viewport.getBoundingClientRect().top - viewport.clientTop;
    setPosition(viewY >= viewport.clientHeight - 2 ? 1 : (viewY + viewport.scrollTop - frame.top) / frame.height);
  });
  const endDrag = event => {
    if (event.pointerId !== drag?.pointer) return;
    drag = null;
    document.removeEventListener?.('selectstart', suppressSelection);
    divider.classList.remove('is-comparison-dragging');
    if (divider.hasPointerCapture(event.pointerId)) divider.releasePointerCapture(event.pointerId);
  };
  ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(type => divider.addEventListener(type, endDrag));
  divider.addEventListener('dblclick', event => {
    event.preventDefault();
    setPosition(1);
  });
  divider.addEventListener('keydown', event => {
    const next = {Home: 0, End: 1, ArrowUp: position - .025, ArrowDown: position + .025}[event.key];
    if (typeof next !== 'number') return;
    event.preventDefault();
    setPosition(next);
  });

  function clear() {
    if (drag) endDrag({pointerId: drag.pointer});
    processed.removeEventListener('load', render);
    processed.removeAttribute('src');
    processed.remove();
    aligned?.remove();
    track.remove();
    if (available) onAvailable?.(false);
  }
  return {update, clear, position: () => position, setPosition};
}
