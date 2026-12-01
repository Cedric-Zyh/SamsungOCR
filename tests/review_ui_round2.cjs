const assert = require('node:assert/strict');
const test = require('node:test');
const {createReviewPreview} = require('../static/modules/review/review_preview.mjs');
const {createReviewImage} = require('../static/modules/review/review_image.mjs');

function element() {
  const listeners = new Map(), classes = new Set(), captures = new Set();
  const animations = [];
  return {
    src: '', disabled: false, textContent: '', dataset: {}, attributes: {}, style: {},
    animations, animate(frames, options) {
      const animation = {frames, options, cancelled: false, cancel() { this.cancelled = true; }};
      animations.push(animation);
      return animation;
    },
    classList: {contains: name => classes.has(name), add: name => classes.add(name), remove: name => classes.delete(name),
      toggle: (name, enabled) => enabled ? classes.add(name) : classes.delete(name)},
    setAttribute(name, value) { this.attributes[name] = String(value); },
    removeAttribute(name) { delete this.attributes[name]; if (name === 'src') this.src = ''; },
    addEventListener(type, callback) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(callback); },
    removeEventListener(type, callback) { listeners.set(type, (listeners.get(type) || []).filter(handler => handler !== callback)); },
    dispatch(type, details = {}) {
      for (const callback of listeners.get(type) || []) callback({target: this, button: 0, pointerId: 1, preventDefault() {}, ...details});
    },
    setPointerCapture: id => captures.add(id), hasPointerCapture: id => captures.has(id), releasePointerCapture: id => captures.delete(id),
    scrollLeft: 100, scrollTop: 100, scrollTo(left, top) { this.scrollLeft = left; this.scrollTop = top; },
  };
}

function harness({reduceMotion = false} = {}) {
  const nodes = new Map(), loaders = [], controls = [element(), element()];
  const $ = selector => { if (!nodes.has(selector)) nodes.set(selector, element()); return nodes.get(selector); };
  const ui = {$, $$: selector => selector === '[data-zoom]' ? controls : []};
  const environment = {window: {matchMedia: () => ({matches: reduceMotion})}};
  const controller = createReviewPreview({environment, ui, createImage: () => {
    const loader = {...element(), naturalWidth: 800}; loaders.push(loader); return loader;
  }});
  let retries = 0, fallbacks = 0;
  const attach = (afterSave = false) => controller.attach({}, {afterSave, retry: () => retries++, fallback: () => fallbacks++});
  attach();
  return {controller, $, controls, loaders, attach, counts: () => ({retries, fallbacks})};
}

const page = {url: '/files/page.jpg', label: '整页回单', group: 'page'};
const date = {url: '/files/date.jpg', label: '日期区域 1', group: 'date'};
const seal = {url: '/files/seal.jpg', label: '印章区域 1', group: 'seal'};

test('switching regions hides the old image and blocks zoom until the requested image is loaded', () => {
  const h = harness(), image = h.$('[data-preview]'), viewport = h.$('[data-image-viewport]');
  h.controller.show(page, {alt: 'A · 整页回单'});
  h.loaders[0].onload();
  assert.equal(image.src, page.url);
  assert.equal(image.classList.contains('hidden'), false);
  h.controller.show(date, {alt: 'A · 日期区域 1', caption: '当前核对日期'});
  assert.equal(image.src, '');
  assert.equal(image.classList.contains('hidden'), true);
  assert.equal(viewport.attributes['aria-busy'], 'true');
  assert.match(h.$('[data-image-message]').textContent, /正在加载日期/);
  assert(h.controls.every(button => button.disabled));
  h.loaders[1].onload();
  assert.equal(image.src, date.url);
  assert.equal(image.alt, 'A · 日期区域 1');
  assert.equal(viewport.dataset.imageState, 'ready');
  assert.equal(viewport.attributes['aria-busy'], 'false');
  assert(h.controls.every(button => !button.disabled));
  assert.equal(h.$('[data-image-caption]').textContent, '当前核对日期');
});

test('failed region provides retry and full-page recovery without exposing broken imagery', () => {
  const h = harness();
  h.controller.show(date, {canFallback: true});
  h.loaders[0].onerror();
  assert.equal(h.$('[data-image-viewport]').dataset.imageState, 'error');
  assert.equal(h.$('[data-preview]').classList.contains('hidden'), true);
  assert.equal(h.$('[data-image-retry]').classList.contains('hidden'), false);
  assert.equal(h.$('[data-image-fallback]').classList.contains('hidden'), false);
  h.$('[data-image-retry]').dispatch('click'); h.$('[data-image-fallback]').dispatch('click');
  assert.deepEqual(h.counts(), {retries: 1, fallbacks: 1});
  h.controller.show(date, {retry: true, canFallback: true});
  assert.match(h.loaders[1].src, /^\/files\/date\.jpg\?_preview_retry=/);
  h.loaders[1].onload();
  assert.equal(h.$('[data-image-viewport]').dataset.imageState, 'ready');
  assert.equal(h.$('[data-image-empty]').classList.contains('hidden'), true);
});

test('out-of-order load and error events never replace the currently requested region', () => {
  const h = harness();
  h.controller.show(page);
  const oldLoad = h.loaders[0].onload, oldError = h.loaders[0].onerror;
  h.controller.show(date);
  const dateLoad = h.loaders[1].onload, dateError = h.loaders[1].onerror;
  oldLoad(); oldError();
  assert.equal(h.$('[data-image-viewport]').dataset.imageState, 'loading');
  h.controller.show(seal);
  h.loaders[2].onload();
  dateError(); dateLoad(); oldLoad();
  assert.equal(h.$('[data-preview]').src, seal.url);
  assert.equal(h.$('[data-image-viewport]').dataset.imageState, 'ready');
});

test('locating an issue highlights the current crop and its check together after load', () => {
  const h = harness(), viewport = h.$('[data-image-viewport]');
  const dateCard = element(), sealCard = element();
  dateCard.classList.add('review-focus-target');
  sealCard.classList.add('review-focus-target');
  h.controller.show(date, {focusTarget: dateCard});
  const staleLoad = h.loaders[0].onload;
  h.controller.show(seal, {focusTarget: sealCard});
  staleLoad();
  assert.equal(dateCard.animations.length, 0);
  assert.equal(viewport.animations.length, 0);
  h.loaders[1].onload();
  assert.equal(viewport.animations.length, 1);
  assert.equal(sealCard.animations.length, 1);
  assert.deepEqual(viewport.animations[0].options, sealCard.animations[0].options);
  assert.equal(viewport.animations[0].options.duration, 600);
  h.controller.show(page);
  assert.equal(sealCard.animations[0].cancelled, true);
  assert.equal(viewport.animations[0].cancelled, true);
});

test('failed images and reduced motion keep the selected check visible without a pulse', () => {
  const card = element();
  card.classList.add('review-focus-target');
  const normal = harness();
  normal.controller.show(date, {focusTarget: card});
  normal.loaders[0].onerror();
  const reduced = harness({reduceMotion: true});
  reduced.controller.show(date, {focusTarget: card});
  reduced.loaders[0].onload();
  assert.equal(reduced.$('[data-image-viewport]').dataset.imageState, 'ready');
  assert.equal(card.classList.contains('review-focus-target'), true);
  assert.deepEqual(card.animations, []);
  assert.deepEqual(normal.$('[data-image-viewport]').animations, []);
  assert.deepEqual(reduced.$('[data-image-viewport]').animations, []);
});

test('post-save preview fades once, when the first available image is ready', () => {
  const h = harness(), image = h.$('[data-preview]');
  h.attach(true);
  h.controller.show(date);
  assert.equal(image.classList.contains('review-next-image'), false);
  h.loaders[0].onerror();
  assert.equal(image.classList.contains('review-next-image'), false);
  h.controller.show(page);
  h.loaders[1].onload();
  assert.equal(image.classList.contains('review-next-image'), true);
  h.controller.show(seal);
  h.loaders[2].onload();
  assert.equal(image.classList.contains('review-next-image'), false);
});

test('aligned image changes keep the old crop and viewport until the new crop is ready', () => {
  const h = harness(), image = h.$('[data-preview]'), viewport = h.$('[data-image-viewport]');
  const overlay = element();
  overlay.remove = () => { overlay.removed = true; };
  image.cloneNode = () => overlay;
  image.getAttribute = name => name === 'src' ? image.src : '';
  viewport.append = node => { viewport.previous = node; };
  h.controller.show(date, {caption: '日期原图'}); h.loaders[0].onload();
  viewport.scrollLeft = 124; viewport.scrollTop = 82;
  h.controller.show({...date, url:'/files/date-clean.png'}, {preserveView:true, caption:'日期去色图'});
  assert.equal(image.src, date.url);
  assert.equal(image.classList.contains('hidden'), false);
  assert.equal(h.$('[data-image-caption]').textContent, '日期原图');
  h.loaders[1].onload();
  assert.equal(image.src, '/files/date-clean.png');
  assert.deepEqual([viewport.scrollLeft, viewport.scrollTop], [124, 82]);
  assert.equal(viewport.previous.classList.contains('review-comparison-before'), true);
  h.controller.show(seal);
  assert.equal(overlay.removed, true);
});

test('a page marker waits for the full image, centers on that box and keeps the user view on aligned changes', () => {
  const viewport = {...element(), clientWidth: 420, clientHeight: 360, append(node) { this.marker = node; }};
  const image = {...element(), naturalWidth: 1600, offsetLeft: 16, offsetTop: 16, clientLeft: 1, clientTop: 1};
  Object.defineProperties(image, {
    clientWidth: {get: () => (parseFloat(image.style.width) || 100) * 4},
    clientHeight: {get: () => (parseFloat(image.style.width) || 100) * 6},
  });
  image.classList.add('hidden');
  const marker = {...element(), remove() { this.removed = true; }};
  const label = element(), reviewState = {reviewZoom: 1};
  const nodes = {'[data-preview]': image, '[data-image-viewport]': viewport, '[data-zoom-label]': label};
  const controller = createReviewImage({environment: {window: {matchMedia: () => ({matches:true})}, document: {createElement: () => marker}},
    ui: {$: selector => nodes[selector], $$: () => []}, reviewState});
  controller.attach({});
  controller.reset();
  controller.locate([.5, .6, .2, .1], '印章');
  assert.equal(marker.hidden, true);
  image.classList.remove('hidden'); image.dispatch('load');
  assert.equal(marker.hidden, false);
  assert.equal(marker.attributes['aria-label'], '印章所在位置');
  assert.equal(label.textContent, '400%');
  assert.equal(marker.style.left, '817px');
  assert.deepEqual([viewport.scrollLeft, viewport.scrollTop], [767, 1397]);
  controller.reset({preserveView: true});
  assert.equal(marker.removed, true);
  assert.deepEqual([reviewState.reviewZoom, viewport.scrollLeft, viewport.scrollTop], [4, 767, 1397]);
});

test('whole-page comparison starts below the original and stays aligned while dragging, panning and zooming', () => {
  const layers = [], viewport = {...element(), clientWidth:420, clientHeight:360, clientTop:0,
    append(...nodes) { layers.push(...nodes); }, getBoundingClientRect: () => ({left:0, top:50})};
  const image = {...element(), naturalWidth:800, naturalHeight:1200, offsetLeft:16, offsetTop:16, clientLeft:1, clientTop:1,
    getBoundingClientRect: () => ({left:16, top:66})};
  Object.defineProperties(image, {
    clientWidth: {get: () => (parseFloat(image.style.width) || 100) * 4},
    clientHeight: {get: () => (parseFloat(image.style.width) || 100) * 6},
  });
  const uploadLink = {...element(), hidden:true, removeAttribute(name) { delete this[name]; }};
  const nodes = {'[data-preview]': image, '[data-image-viewport]': viewport, '[data-zoom-label]': element(),
    '[data-page-upload]': uploadLink};
  const document = {createElement() { return {...element(), children:[], append(...nodes) { this.children.push(...nodes); },
    focus() {}, remove() { this.removed = true; }}; }};
  const controller = createReviewImage({environment:{document, window:{}}, ui:{$: selector => nodes[selector], $$: () => []}, reviewState:{}});
  controller.attach({});
  controller.reset();
  image.classList.add('hidden');
  const region = {group:'requirement', box:[.05,.3,.45,.04], label:'签章要求'};
  controller.showPageLayers([region]);
  controller.setPageComparison({url:'/files/clean.png', label:'单证通整页上传图'});
  const [button, processed, track] = layers;
  const [offset, divider] = track.children;
  assert.equal(button.hidden, true);
  assert.equal(processed.src, '');
  image.classList.remove('hidden');
  image.dispatch('load');
  assert.equal(button.style.top, '197px');
  assert.equal(processed.src, '/files/clean.png');
  Object.assign(processed, {naturalWidth:800, naturalHeight:1200});
  processed.dispatch('load');
  assert.equal(uploadLink.hidden,false);
  assert.equal(uploadLink.href,'/files/clean.png');
  assert.equal(processed.style.clipPath, 'inset(100% 0 0)');
  assert.equal(track.style.top, '17px');
  assert.equal(offset.style.height, '576px');
  viewport.scrollTop = 90;
  viewport.dispatch('scroll');
  assert.equal(track.style.top, '17px');
  assert.equal(offset.style.height, '576px');
  viewport.scrollTop = 0;
  let prevented = false;
  divider.dispatch('pointerdown', {clientY:409, preventDefault:() => { prevented = true; }});
  assert.equal(prevented, true);
  divider.dispatch('pointermove', {clientY:408});
  assert.equal(divider.classList.contains('is-comparison-dragging'), false);
  divider.dispatch('pointermove', {clientY:247});
  assert.equal(processed.style.clipPath, 'inset(30% 0 0)');
  assert.equal(offset.style.height, '156px');
  assert.equal(divider.classList.contains('is-comparison-dragging'), true);
  assert.deepEqual(divider.children.slice(1).map(tag => [tag.textContent, tag.hidden]), [['原图',false], ['实际上传',false]]);
  divider.dispatch('pointerup');
  assert.equal(divider.classList.contains('is-comparison-dragging'), false);
  const saved = controller.captureView();
  assert.equal(saved.comparisonPosition, .3);
  viewport.dispatch('pointerdown', {target:{closest: () => divider}});
  assert.equal(viewport.hasPointerCapture(1), false);
  viewport.scrollTop = 120;
  viewport.dispatch('scroll');
  controller.zoom(2);
  assert.equal(processed.style.height, '1200px');
  assert.equal(button.style.top, '377px');
  divider.dispatch('dblclick');
  assert.equal(processed.style.clipPath, 'inset(100% 0 0)');
  assert.equal(divider.attributes['aria-valuenow'], '100');
  Object.assign(processed, {naturalWidth:800, naturalHeight:300});
  processed.dispatch('load');
  assert.equal(divider.hidden, true);
  assert.equal(uploadLink.hidden,true);
  controller.reset();
  assert(layers.every(node => node.removed));
  controller.showPageLayers([region]);
  controller.setPageComparison({url:'/files/clean.png', label:'单证通整页上传图'});
  const restored = layers.at(-2);
  Object.assign(restored, {naturalWidth:800, naturalHeight:1200});
  restored.dispatch('load');
  assert.equal(restored.style.clipPath, 'inset(100% 0 0)');
});

test('cropped uploads omit discarded rows in the aligned view and stop selection only during a drag', async () => {
  const {createPageComparison} = await import('../static/modules/review/page_comparison.mjs');
  const layers = [], drawn = [], lifecycle = [];
  const viewport = {...element(), clientWidth:400, clientHeight:600, clientTop:0,
    append(...items) { layers.push(...items); }, getBoundingClientRect: () => ({top:0})};
  const document = {...element(), createElement(tag) {
    return {...element(), children:[], append(...items) { this.children.push(...items); }, focus() {}, remove() {},
      getContext: tag === 'canvas' ? () => ({fillRect: (...args) => drawn.push(args),
        drawImage: (_, ...args) => drawn.push(args)}) : undefined};
  }};
  const original = {naturalWidth:800,naturalHeight:1200};
  const comparison = createPageComparison({document,viewport,original,url:'/files/crop.png',label:'签收区',
    cropped:true,layout:{width:800,height:1200,pieces:[[0,250,800,350,0],[20,350,90,380,110],[0,600,800,1200,150]]},
    onAvailable: value => lifecycle.push(value)});
  comparison.update({top:0,left:0,width:400,height:600});
  const [image, track] = layers;
  const [, divider] = track.children;
  Object.assign(image,{naturalWidth:800,naturalHeight:750});
  image.dispatch('load');
  const canvas = layers.at(-1);
  assert.equal(image.hidden,true);
  assert.deepEqual(drawn, [[0,0,800,1200],[0,0,800,100,0,250,800,100],
    [20,110,70,30,20,350,70,30],[0,150,800,600,0,600,800,600]]);
  let prevented = 0;
  const select = () => document.dispatch('selectstart', {preventDefault() { prevented++; }});
  select();
  divider.dispatch('pointerdown', {clientY:590});
  select();
  divider.dispatch('pointermove', {clientY:400});
  divider.dispatch('pointercancel');
  select();
  assert.equal(prevented,1);
  assert.equal(divider.hasPointerCapture(1),false);
  assert.match(canvas.style.clipPath, /^inset\(/u);
  comparison.clear();
  assert.deepEqual(lifecycle,[true,false]);
});

test('a superseded crop transition cannot replace the latest image', () => {
  const h = harness(), image = h.$('[data-preview]');
  h.controller.show(page); h.loaders[0].onload();
  let reveal;
  h.controller.show(date, {transition: commit => { reveal = commit; }});
  h.loaders[1].onload();
  assert.equal(image.src, page.url);
  h.controller.show(seal); h.loaders[2].onload();
  reveal();
  assert.equal(image.src, seal.url);
});

test('the whole-page preview falls back to the same annotated page if the original is unavailable', () => {
  const h = harness(), image = h.$('[data-preview]');
  h.controller.show({...page, url:'/files/original.jpg', fallbackUrl:page.url});
  const loader = h.loaders[0];
  loader.onerror();
  assert.equal(loader.src, page.url);
  loader.onload();
  assert.equal(image.src, page.url);
});

test('leaving or replacing the review cancels pending image feedback', () => {
  const h = harness();
  h.controller.show(page);
  const stale = h.loaders[0].onload;
  h.controller.cancel();
  stale();
  assert.equal(h.$('[data-preview]').src, '');
  h.attach();
  h.controller.show(date);
  h.loaders[1].onload();
  stale();
  assert.equal(h.$('[data-preview]').src, date.url);
});

test('records without previews and failed full-page images offer only available actions', () => {
  const h = harness();
  h.controller.show(null);
  assert.equal(h.loaders.length, 0);
  assert.equal(h.$('[data-image-viewport]').dataset.imageState, 'empty');
  assert.equal(h.$('[data-image-retry]').classList.contains('hidden'), true);
  h.controller.show(page);
  h.loaders[0].naturalWidth = 0;
  h.loaders[0].onload();
  assert.equal(h.$('[data-image-viewport]').dataset.imageState, 'error');
  assert.equal(h.$('[data-image-fallback]').classList.contains('hidden'), true);
});

test('changing the preview resets and releases an active image drag', () => {
  const nodes = new Map();
  const $ = selector => {
    if (selector === '[data-review-divider]') return null;
    if (!nodes.has(selector)) nodes.set(selector, element()); return nodes.get(selector);
  };
  const controller = createReviewImage({environment: {}, ui: {$, $$: () => []}, reviewState: {reviewZoom: 1}});
  controller.attach({});
  const viewport = $('[data-image-viewport]');
  viewport.dispatch('pointerdown', {clientX: 100, clientY: 100});
  assert.equal(viewport.hasPointerCapture(1), true);
  controller.reset();
  viewport.dispatch('pointermove', {clientX: 20, clientY: 20});
  assert.equal(viewport.hasPointerCapture(1), false);
  assert.equal(viewport.classList.contains('is-dragging'), false);
  assert.equal(viewport.scrollLeft, 0);
});
