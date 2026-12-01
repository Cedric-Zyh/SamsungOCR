const test = require('node:test');
const assert = require('node:assert/strict');
const {matchesResultFilters, createResultFilters, sampleFilterEvidence} = require('../static/modules/samples/result_filters.mjs');
const {createSampleCenter, sampleScope} = require('../static/modules/samples/center.mjs');
const cell = (state, value = '', accuracy = '待标注') => ({state,value,recognized:Boolean(value),accuracy});
const items = [
  {filename:'one.jpg',company:'甲',status:'已完成',result_id:1,signature:'匹配',result_filters:{
    date:cell('未识别'),seals:{combined:cell('匹配','综合章'),qingtong_template:cell('匹配','甲章'),qingtong_ocr:cell('不匹配','乙章','正确')}}},
  {filename:'two.jpg',company:'甲',status:'已完成',result_id:2,signature:'不匹配',result_filters:{
    date:cell('不匹配','2025-02-13','正确'),seals:{combined:cell('匹配','综合章'),qingtong_template:cell('匹配','甲章'),qingtong_ocr:cell('匹配','甲章','错误')}}},
  {filename:'other.jpg',company:'乙',status:'已完成',result_id:3,signature:'匹配',result_filters:{
    date:cell('未识别'),seals:{qingtong_ocr:cell('不匹配','乙章')}}},
];

const multiSourceItem = () => ({filename:'multi.jpg',company:'甲',status:'已完成',result_id:4,signature:'匹配',
  result_filters:{date:cell('匹配','2025-02-13','正确'),dates:{
    combined:cell('匹配','2025-02-13','正确'),
    'local:paddle_v6':cell('不匹配','2025-02-12','错误'),danzhengtong:cell('匹配','2025-02-13','正确')},
  signatures:{combined:cell('匹配','王五'),'local:paddle_v6':cell('不匹配','李四'),danzhengtong:cell('匹配','王五')},
  seals:{combined:cell('匹配','甲章')}}});
function nodes() {
  const map = new Map(), store = new Map(), documentHandlers = {};
  const $ = selector => {
    if (!map.has(selector)) map.set(selector, {value:'',dataset:{},innerHTML:'',textContent:'',scrollTop:0,open:false,
      hidden:false,disabled:false,handlers:{},attributes:{},classList:{toggle(){},add(){},remove(){}},
      addEventListener(name,fn){this.handlers[name]=fn;},setAttribute(name,value){this.attributes[name]=value;},
      contains(){return false;},focus(){},
    });
    return map.get(selector);
  };
  const environment = {document:{activeElement:null,addEventListener(name,handler){documentHandlers[name]=handler;}},window:{addEventListener(){},localStorage:{
    getItem:key=>store.get(key),setItem:(key,value)=>store.set(key,value)}}};
  return {$,environment,documentHandlers};
}

test('filters compose across company, date and independent seal channels', () => {
  const filters = {date:'未识别',sealSource:'qingtong_ocr',seal:'不匹配',compareSource:'qingtong_template',compareSeal:'匹配'};
  assert.deepEqual(sampleScope(items,{company:'甲',resultFilters:filters}),[items[0]]);
  assert.equal(matchesResultFilters(items[0],{seal:'匹配'}),true);
  assert.equal(matchesResultFilters(items[0],{sealSource:'qingtong_ocr',seal:'匹配'}),false);
  assert.equal(matchesResultFilters(items[1],{date:'recognized',dateAccuracy:'正确',signature:'不匹配'}),true);
  assert.equal(matchesResultFilters(items[1],{date:'匹配',dateAccuracy:'正确'}),false);
});

test('date and signature filters use their selected source and date accuracy follows that source', () => {
  const item=multiSourceItem();
  assert(matchesResultFilters(item,{dateSource:'local:paddle_v6',date:'不匹配',dateAccuracy:'错误'}));
  assert(!matchesResultFilters(item,{dateSource:'danzhengtong',date:'不匹配'}));
  assert(matchesResultFilters(item,{dateSource:'danzhengtong',date:'匹配',dateAccuracy:'正确'}));
  assert(!matchesResultFilters(item,{dateSource:'local:paddle_v6',dateAccuracy:'正确'}));
  assert(matchesResultFilters(item,{signatureSource:'local:paddle_v6',signature:'不匹配'}));
  assert(!matchesResultFilters(item,{signatureSource:'danzhengtong',signature:'不匹配'}));
  assert(matchesResultFilters(item,{dateSource:'local:paddle_v6',date:'不匹配',
    signatureSource:'danzhengtong',signature:'匹配',seal:'匹配'}));
});

test('specific date and signature sources never fall back to a combined reading', () => {
  const legacy=structuredClone(items[1]);
  assert(!matchesResultFilters(legacy,{dateSource:'danzhengtong',date:'recognized'}));
  assert(!matchesResultFilters(legacy,{signatureSource:'local:paddle_v6',signature:'不匹配'}));
  assert(matchesResultFilters(legacy,{dateSource:'danzhengtong',date:'缺少结果'}));
  assert(matchesResultFilters(legacy,{signatureSource:'local:paddle_v6',signature:'缺少结果'}));
  const pending=multiSourceItem();pending.status='测试中';
  pending.result_filters.signatures.danzhengtong=cell('测试中');
  assert(matchesResultFilters(pending,{signatureSource:'local:paddle_v6',signature:'不匹配'}));
  assert(matchesResultFilters(pending,{signatureSource:'danzhengtong',signature:'测试中'}));
});

test('date and signature source controls, chips and reset remain independent', () => {
  const {$,environment}=nodes();let changes=0;
  const filters=createResultFilters({environment,ui:{$},changed:()=>changes++});filters.initialize();
  for(const key of ['date-source','signature-source']) {
    assert.match($(`#sample-filter-${key}`).innerHTML,/本地 · PP-OCRv6/);
    assert.match($(`#sample-filter-${key}`).innerHTML,/单证通/);
    assert.doesNotMatch($(`#sample-filter-${key}`).innerHTML,/清瞳/);
    assert.equal($(`#sample-filter-${key}`).value,'combined');
  }
  $('#sample-filter-date-source').value='local:paddle_v6';$('#sample-filter-date-source').handlers.change();
  $('#sample-filter-signature-source').value='danzhengtong';$('#sample-filter-signature-source').handlers.change();
  filters.render(5,10,false,false);
  assert.match($('#sample-result-filter-chips').innerHTML,/日期来源：本地 · PP-OCRv6/);
  assert.match($('#sample-result-filter-chips').innerHTML,/签名来源：单证通/);
  $('#sample-result-filter-chips').handlers.click({target:{closest:()=>({dataset:{clearResultFilter:'dateSource'}})}});
  assert.equal(filters.current().dateSource,'combined');
  assert.equal(filters.current().signatureSource,'danzhengtong');
  filters.reset();
  assert.equal(filters.current().signatureSource,'combined');
  assert.equal(changes,4);
});

test('not run, failed, missing and pending channel states remain separate', () => {
  for (const state of ['未运行','调用失败','缺少结果','未识别','测试中']) {
    const item = {status:'已完成',result_filters:{date:cell(state),seals:{qingtong_ocr:cell(state)}}};
    assert(matchesResultFilters(item,{date:state,sealSource:'qingtong_ocr',seal:state}));
    assert(!matchesResultFilters(item,{date:'recognized'}));
    assert.equal(matchesResultFilters(item,{date:'未识别'}),state==='未识别');
  }
  assert(matchesResultFilters({status:'测试中'},{date:'测试中',signature:'测试中'}));
  assert(!matchesResultFilters({status:'测试中',signature:'匹配'},{signature:'匹配'}));
});

test('filter popover keeps active conditions and count, starts closed, and removes one chip', () => {
  const {$,environment} = nodes();
  let changes=0;
  const filters = createResultFilters({environment,ui:{$},changed:()=>changes++});
  filters.initialize();
  const sealOptions = $('#sample-filter-seal').innerHTML;
  assert.match(sealOptions, /value="匹配">匹配/);
  assert.match(sealOptions, /value="不匹配">不匹配/);
  assert.match(sealOptions, /value="部分匹配">部分匹配/);
  assert.doesNotMatch(sealOptions, /需人工复核|满足要求|部分满足|未识别/);
  assert.equal($('#sample-result-filters-body').hidden,true);
  $('#sample-result-filters-toggle').handlers.click();
  assert.equal($('#sample-result-filters-toggle').attributes['aria-expanded'],'true');
  $('#sample-filter-date').value='未识别';
  $('#sample-filter-date').handlers.change();
  filters.render(12,100,false,false);
  assert.match($('#sample-result-filter-chips').innerHTML,/日期：未识别/);
  assert.equal($('#sample-result-filters-count').textContent,'符合条件 12 张');
  $('#sample-result-filters-toggle').handlers.click();
  assert.equal($('#sample-result-filters-body').hidden,true);
  filters.render(9,100,false,false);
  assert.equal(filters.current().date,'未识别');
  assert.match($('#sample-result-filter-chips').innerHTML,/日期：未识别/);
  assert.equal($('#sample-result-filters-count').textContent,'符合条件 9 张');
  $('#sample-result-filter-chips').handlers.click({target:{closest:()=>({dataset:{clearResultFilter:'date'}})}});
  assert.equal(filters.current().date,'');
  assert.equal(changes,2);
  $('#sample-result-filters-toggle').handlers.click();
  const second=createResultFilters({environment,ui:{$},changed:()=>{}});
  second.initialize();
  assert.equal($('#sample-result-filters-body').hidden,true);
});

test('filter popover closes outside or on Escape without clearing applied conditions', () => {
  const {$,environment,documentHandlers} = nodes();
  const filters = createResultFilters({environment,ui:{$},changed(){}});
  filters.initialize();
  $('#sample-result-filters-toggle').handlers.click();
  $('#sample-filter-date').value='未识别'; $('#sample-filter-date').handlers.change();
  filters.render(2,10,false,false);
  assert.equal($('#sample-result-filters-badge').hidden,false);
  assert.equal($('#sample-result-filters-badge').textContent,1);
  assert.equal($('#sample-active-filters').hidden,false);
  let prevented=false;
  documentHandlers.keydown({key:'Escape',preventDefault(){prevented=true;}});
  assert(prevented);
  assert.equal($('#sample-result-filters-body').hidden,true);
  assert.equal(filters.current().date,'未识别');
  $('#sample-result-filters-toggle').handlers.click();
  documentHandlers.click({target:{}});
  assert.equal($('#sample-result-filters-body').hidden,true);
  filters.reset(); filters.render(10,10,false,false);
  assert.equal($('#sample-active-filters').hidden,true);
  assert.equal($('#sample-result-filters-badge').hidden,true);
});

test('grid/list switch preserves checked samples and batch toolbar appears only for a selection', async () => {
  const {$,environment} = nodes();
  const views=['grid','list'].map(view=>{const node=$(`[view-${view}]`);node.dataset.sampleView=view;return node;});
  const statuses=['','未测试','测试中','已完成','运行失败'].map(status=>{
    const node=$(`[status-${status}]`);node.dataset.sampleStatus=status;return node;
  });
  const $$=selector=>selector==='[data-sample-view]'?views:selector==='[data-sample-status]'?statuses:[];
  const center=createSampleCenter({environment,ui:{$,$$,toast(){}},flushSettings:async()=>{},
    services:{samples:{list:async()=>({items:structuredClone(items),companies:[{name:'甲',count:2},{name:'乙',count:1}]})}}});
  center.initialize();await center.load();
  assert.equal($('#sample-batch-actions').hidden,true);
  assert.equal($('#sample-grid').dataset.view,'grid');
  assert.match(statuses[3].innerHTML,/>3<\/span>/);
  $('#sample-grid').handlers.change({target:{matches:()=>true,checked:true,closest:()=>({dataset:{filename:'one.jpg'}})}});
  assert.equal($('#sample-batch-actions').hidden,false);
  views[1].handlers.click();
  assert.equal($('#sample-grid').dataset.view,'list');
  assert.equal(views[1].attributes['aria-pressed'],'true');
  assert.match($('#sample-clear-selection').textContent,/已选 1 张/);
  assert.equal(environment.window.localStorage.getItem('sample-library-view-v1'),'list');
  $('#sample-clear-selection').handlers.click();
  assert.equal($('#sample-batch-actions').hidden,true);
});

test('source evidence is independent and escapes values embedded in card attributes', () => {
  const item = {status:'已完成',result_filters:{seals:{qingtong_ocr:cell('不匹配','<img onerror="bad">')}}};
  const html = sampleFilterEvidence(item,{sealSource:'qingtong_ocr'});
  assert.match(html,/清瞳 · 文字 OCR：不匹配/);
  assert.match(html,/&lt;img/);
  assert.doesNotMatch(html,/<img/);
});

test('date and signature source evidence identifies its stage and escapes receiver text', () => {
  const item=multiSourceItem();item.result_filters.signatures.danzhengtong.value='<img onerror="bad">';
  const html=sampleFilterEvidence(item,{dateSource:'local:paddle_v6',signatureSource:'danzhengtong'});
  assert.match(html,/日期 · 本地 · PP-OCRv6：不匹配/);
  assert.match(html,/签名 · 单证通：匹配/);
  assert.match(html,/2025-02-12/);
  assert.match(html,/&lt;img/);
  assert.doesNotMatch(html,/<img/);
});

test('library filters all pages, resets pagination and selection, and runs only matching samples', async () => {
  const {$,environment} = nodes();
  const rows = [...Array.from({length:8},(_,i)=>({...structuredClone(items[0]),filename:`match-${i}.jpg`})),
    {...structuredClone(items[1]),filename:'nonmatch.jpg'},structuredClone(items[2])];
  let calls=[];
  const center=createSampleCenter({environment,ui:{$,$$:()=>[],toast(){}},flushSettings:async()=>{},
    services:{samples:{list:async()=>({items:rows,companies:[{name:'甲',count:9},{name:'乙',count:1}]}),
      run:async names=>{calls.push(names);return {accepted:names,skipped:[]};}}}});
  center.initialize();await center.load();
  $('#sample-next').handlers.click();
  assert.equal($('#sample-page-number').textContent,'2 / 2');
  $('#sample-filter-date').value='未识别';$('#sample-filter-date').handlers.change();
  assert.equal($('#sample-page-number').textContent,'1 / 2');
  assert.match($('#sample-page-info').textContent,/共 9 张/);
  $('#sample-company-list').handlers.click({target:{closest:()=>({dataset:{company:'甲',requirement:''}})}});
  assert.match($('#sample-page-info').textContent,/共 8 张/);
  // Select one visible item, then changing a result condition clears it.
  $('#sample-grid').handlers.change({target:{matches:()=>true,checked:true,closest:()=>({dataset:{filename:'match-0.jpg'}})}});
  assert.match($('#sample-clear-selection').textContent,/已选 1 张/);
  $('#sample-filter-seal-source').value='qingtong_ocr';$('#sample-filter-seal-source').handlers.change();
  $('#sample-filter-seal').value='不匹配';$('#sample-filter-seal').handlers.change();
  assert.match($('#sample-clear-selection').textContent,/已选 0 张/);
  $('#sample-result-filters-run').handlers.click();
  assert.equal($('#sample-run-scope').value,'filtered');
  assert.deepEqual(calls,[]);
  await $('#sample-run-confirm').handlers.click();
  assert.deepEqual(calls,[Array.from({length:8},(_,i)=>`match-${i}.jpg`)]);
});
