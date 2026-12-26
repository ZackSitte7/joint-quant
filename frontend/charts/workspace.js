const archiveViewer=window.STRUCTURE_ARCHIVE_VIEWER||null;
const archiveMemory=new Map();
let archiveDbPromise;
const seriesCache=new Map(), pending=new Map(), menu=document.querySelector('#menu');
const seriesKey=(symbol,period,days=3,dates)=>symbol+'|'+period+'|'+(dates?dates.from+'/'+dates.to:days);
let pageHistoryDbPromise;
const deletingPageHistory=new WeakSet();
const pageHistoryPrefix=id=>'page-history:'+id+'|';
function pageHistoryDb(){
  return pageHistoryDbPromise??=new Promise((resolve,reject)=>{
    const request=indexedDB.open('structure-reminder-page-history',1);
    request.onupgradeneeded=()=>request.result.createObjectStore('series');
    request.onsuccess=()=>resolve(request.result);
    request.onerror=()=>reject(request.error);
  }).catch(error=>{pageHistoryDbPromise=null;throw error});
}
function pageHistoryTransaction(db,mode,operation){
  return new Promise((resolve,reject)=>{
    const transaction=db.transaction('series',mode);
    const request=operation(transaction.objectStore('series'));
    transaction.oncomplete=()=>resolve(request?.result);
    transaction.onabort=()=>reject(transaction.error||Error('本地历史行情存储失败'));
  });
}
async function removePageHistory(owners){
  owners.forEach(owner=>deletingPageHistory.add(owner));
  const records=[];
  try{
    const db=await pageHistoryDb();
    await pageHistoryTransaction(db,'readwrite',store=>{
      for(const owner of owners){
        const cursor=store.openCursor(IDBKeyRange.bound([owner.id],[owner.id,[]]));
        cursor.onsuccess=()=>{
          const entry=cursor.result;
          if(!entry)return;
          records.push([entry.key,entry.value]);
          entry.delete();entry.continue();
        };
      }
    });
    for(const key of seriesCache.keys()){
      if(owners.some(owner=>key.startsWith(pageHistoryPrefix(owner.id))))seriesCache.delete(key);
    }
    return records;
  }catch(error){
    owners.forEach(owner=>deletingPageHistory.delete(owner));
    throw error;
  }
}
function historyIncludesToday(dates){
  if(!dates)return false;
  const today=new Date(Date.now()+8*3600000).toISOString().slice(0,10);
  return dates.from<=today&&today<=dates.to;
}
async function readPageHistory(owner,symbol,period,days,dates,needed,onSource){
  const key=seriesKey(symbol,period,days,dates),memoryKey=pageHistoryPrefix(owner.id)+key;
  const cached=seriesCache.get(memoryKey);
  const live=historyIncludesToday(dates);
  if(cached&&(!live||Date.now()-cached.at<850))return cached;
  if(pending.has(memoryKey))return pending.get(memoryKey);
  const job=(async()=>{
    let db,storageError,stored=cached;
    try{
      db=await pageHistoryDb();
      stored??=await pageHistoryTransaction(db,'readonly',store=>store.get([owner.id,key]));
      if(stored&&!live)return cacheSeries(memoryKey,stored);
    }catch(error){storageError=error}
    if(!needed())throw Error('已切换图表');
    let entry;
    try{
      if(DerivedSeries.parse(symbol))entry=await readDerivedSeries(symbol,period,days,needed,dates,onSource);
      else entry=dates?await fetchDatedSeries(symbol,period,dates):await fetchSeries(symbol,period,days);
    }catch(error){
      if(!stored)throw error;
      return {...stored,note:'更新失败，显示本地行情 · '+error.message};
    }
    if(!dates&&!entry.quote?.expired)return entry;
    if(!entry.bars.length||entry.partial||deletingPageHistory.has(owner))return stored||entry;
    const last=entry.bars.at(-1);
    const history={...entry};
    if(live&&stored){
      const first=entry.bars[0].ts;
      history.bars=stored.bars.filter(bar=>bar.ts<first).concat(entry.bars);
      if(last.ts<stored.bars.at(-1).ts)return stored;
      if(stored.savedHistory&&stored.bars.length===history.bars.length&&
          JSON.stringify(stored.bars.at(-1))===JSON.stringify(last)){
        return cacheSeries(memoryKey,{...history,savedHistory:true});
      }
    }
    if(!live)history.quote={...entry.quote,last_price:last.close,datetime:new Date(last.ts*1000).toISOString()};
    if(!storageError){
      try{
        await pageHistoryTransaction(db,'readwrite',store=>store.put({...history,savedHistory:true},[owner.id,key]));
        history.savedHistory=true;
      }catch(error){storageError=error}
    }
    if(storageError)history.note=[history.note,'历史行情未能保存到浏览器'].filter(Boolean).join(' · ');
    if(deletingPageHistory.has(owner))return history;
    return cacheSeries(memoryKey,history);
  })().finally(()=>pending.delete(memoryKey));
  pending.set(memoryKey,job);
  return job;
}
async function readSeries(symbol,period,days=3,needed=()=>true,dates,onSource,owner=page){
  if(!needed())throw Error('已切换图表');
  if(owner?.archiveId)return readArchivedSeries(owner,symbol,period,days,dates);
  if(owner&&(dates||!seriesCache.has(seriesKey(symbol,period,days))||seriesCache.get(seriesKey(symbol,period,days))?.quote?.expired))return readPageHistory(owner,symbol,period,days,dates,needed,onSource);
  if(DerivedSeries.parse(symbol))return readDerivedSeries(symbol,period,days,needed,dates,onSource);
  return dates?fetchDatedSeries(symbol,period,dates):fetchSeries(symbol,period,days);
}
// Leave network slots for interactive updates while long history requests run.
function limitLoads(limit){
  let active=0;
  const queue=[];
  return async task=>{
    if(active>=limit)await new Promise(resolve=>queue.push(resolve));
    else active++;
    try{return await task()}
    finally{
      if(queue.length)queue.shift()();
      else active--;
    }
  };
}
const shortLoads=limitLoads(4),longLoads=limitLoads(2),probeLoads=limitLoads(1);
function loadBars(symbol,period,days,options={},timeout=30000){
  const schedule=options.since||options.preview?shortLoads:longLoads;
  return schedule(()=>requestBars(symbol,period,days,options,timeout));
}
async function requestBars(symbol,period,days,options,timeout){
  const query=new URLSearchParams({symbol,period,days,...options});
  const result=await (await fetch('/api/bars?'+query,{signal:AbortSignal.timeout(timeout)})).json();
  if(!result.ok)throw Object.assign(Error(result.error),{loading:result.loading===true});
  return result;
}
async function fetchDatedSeries(symbol,period,dates){
  const key=seriesKey(symbol,period,365,dates);
  const old=seriesCache.get(key);
  const ended=Date.now()>=Date.parse(dates.to+'T00:00:00+08:00')+86400000;
  if(old&&(ended||Date.now()-old.at<(historyIncludesToday(dates)?850:15000)))return old;
  if(pending.has(key))return pending.get(key);
  const job=(async()=>{
    for(let attempt=0;;attempt++){
      try{
        const result=await loadBars(symbol,period,365,dates);
        return cacheSeries(key,{bars:result.bars,quote:result.quote,at:Date.now(),note:result.data_note});
      }catch(error){
        if(!error.loading||attempt===2)throw error;
      }
    }
  })().finally(()=>pending.delete(key));
  pending.set(key,job);return job;
}
function cacheSeries(key,entry){
  seriesCache.delete(key);seriesCache.set(key,entry);
  if(seriesCache.size>96)seriesCache.delete(seriesCache.keys().next().value);
  return entry;
}
const liveHistoryBackoff=new Map();
const quoteChecks=new Map();
function quoteStamp(quote){
  return DerivedSeries.quoteTime(quote?.datetime||'')||0;
}
async function fetchSeries(symbol,period,days){
  const key=seriesKey(symbol,period,days),old=seriesCache.get(key);
  const liveKey=symbol+'|'+period;
  const backedOff=(liveHistoryBackoff.get(liveKey)||0)>Date.now();
  if(old&&(old.quote?.expired||Date.now()-old.at<(!old.bars.length?15000:backedOff?3000:850)))return old;
  if(pending.has(key))return pending.get(key);
  const job=(async()=>{
    const since=Number(period)&&old&&(old.bars.at(-2)||old.bars.at(-1))?.ts;
    const options=since?{since}:{};
    if(backedOff&&Number(period))options.alternate=1;
    let result;
    try{
      result=await loadBars(symbol,period,days,options,since?18000:30000);
    }catch(error){
      if(!Number(period)||(!error.loading&&error.name!=='TimeoutError'))throw error;
      result=await loadBars(symbol,period,days,{...options,retry:1,alternate:backedOff?0:1},since?18000:30000);
      liveHistoryBackoff.set(liveKey,backedOff?0:Date.now()+60000);
    }
    if(Number(period)&&!result.quote?.expired){
      const stamp=quoteStamp(result.quote);
      const stale=stamp?Date.now()/1000-stamp>60:Date.now()/1000-(result.bars.at(-1)?.ts||0)>Math.max(120,Number(period)*2);
      if(stale&&Date.now()-(quoteChecks.get(key)||0)>30000){
        quoteChecks.set(key,Date.now());
        if(quoteChecks.size>96)quoteChecks.delete(quoteChecks.keys().next().value);
        const alternate=options.alternate?0:1;
        probeLoads(async()=>{
          const other=await requestBars(symbol,period,days,{preview:1,alternate},18000);
          const current=seriesCache.get(key);
          if(!current||quoteStamp(other.quote)<=quoteStamp(current.quote)||
              !(other.bars.at(-1)?.ts>=current.bars.at(-1)?.ts))return;
          liveHistoryBackoff.set(liveKey,alternate?Date.now()+60000:0);
          if(liveHistoryBackoff.size>96)liveHistoryBackoff.delete(liveHistoryBackoff.keys().next().value);
          // Only replace overlapping bars. A gap needs the normal since request.
          if(other.bars[0].ts>current.bars.at(-1).ts)return;
          const bars=current.bars.filter(bar=>bar.ts<other.bars[0].ts).concat(other.bars).slice(-10000);
          cacheSeries(key,{...current,bars,quote:other.quote,at:Date.now()});
        }).catch(()=>{/* The primary result remains visible with its actual timestamp. */});
      }
    }
    const current=seriesCache.get(key);
    if(current&&Number(period)&&(quoteStamp(result.quote)<quoteStamp(current.quote)||
        result.bars.at(-1)?.ts<current.bars.at(-1)?.ts))return current;
    let bars=result.bars;
    if(since&&!bars.length)bars=current?.bars||old.bars;
    else if(since)bars=(current?.bars||old.bars).filter(b=>b.ts<bars[0].ts).concat(bars).slice(-10000);
    const entry=cacheSeries(key,{bars,at:Date.now(),quote:result.quote,
      note:result.quote?.expired?'已到期 · 历史行情':result.data_note});
    return entry;
  })().finally(()=>pending.delete(key));
  pending.set(key,job);return job;
}
const periodOf=p=>p.el.querySelector('.period').value;
function chartProgress(chart,kind){
  const key=kind+'ProgressNode';
  if(!chart[key]){
    const box=element(chart.chartHeading,'div',undefined,'sr-chart-progress');
    const bar=element(box,'progress');bar.setAttribute('aria-label',kind==='merge'?'融合图层加载进度':'行情加载进度');
    const label=element(box,'span');label.setAttribute('role','status');
    chart[key]={box,bar,label};
  }
  return chart[key];
}
function paintChartProgress(chart,kind,done,total,message){
  const {box,bar,label}=chartProgress(chart,kind);
  box.hidden=false;bar.max=total;bar.value=done;bar.setAttribute('aria-valuetext',message||done+'/'+total);
  label.hidden=!message;box.title=message;
  if(label.textContent!==message)label.textContent=message;
}
function seriesProgress(chart,id,key,symbol){
  const derived=DerivedSeries.parse(symbol),sources=derived?.sources.length||1;
  const total=sources+(derived?1:0);
  const state=chart.seriesProgressState?.key===key?chart.seriesProgressState:{key,done:0};
  chart.seriesProgressState=state;
  const active=()=>!chart.dead&&!chart.el.hidden&&chart.request===id&&!chart.replay;
  function paint(message){
    if(active())paintChartProgress(chart,'series',state.done,total,message);
  }
  return {
    begin(){
      if(chart.quoteFailed){paint('上次读取失败 · 正在重试');return}
      if(state.done<total)paint(derived?'行情 '+Math.min(state.done,sources)+'/'+sources+' 路':'正在加载历史行情…');
    },
    source(count){
      state.done=Math.max(state.done,count);
      if(state.done<total)paint('行情 '+Math.min(state.done,sources)+'/'+sources+' 路'+(count===sources?' · 对齐计算':''));
    },
    finish(entry){
      if(entry.partial){
        const phase=entry.historyError?'补历史暂未成功 · '+entry.historyError:'补齐历史';
        paint((entry.bars.length?'已显示 '+entry.bars.length+' 根 · ':'')+phase);
        return;
      }
      state.done=total;
      const count=chart.bars.length;
      const summary=count?(derived?'已计算 '+count+' 个时间点':'已加载 '+count+' 根 K 线'):
        (derived?'所选范围内没有可对齐的行情':'所选范围内暂无可用行情');
      paint(summary+(entry.savedHistory?' · 已存本地':'')+(entry.quote?.expired?' · 已到期':'')+(entry.note&&(!count||chart.config?.otmDates)?' · '+entry.note:''));
    },
    fail(error){
      paint((chart.bars.length?'保留已显示行情 · ':'')+'加载未完成 · '+error.message);
    }
  };
}
async function refresh(p){
  if(p.dead||p.el.hidden||p.replay)return;
  if(p.config?.mergeLayers?.length)refreshMergeLayers(p);
  if(!p.symbol){if(p.seriesProgressNode)p.seriesProgressNode.box.hidden=true;return}
  const symbol=p.symbol,period=periodOf(p),id=++p.request,days=Number(p.el.querySelector('.days').value)||3,dates=p.config?.otmDates,key=seriesKey(symbol,period,days,dates);
  function show(entry){
    p.allBars=entry.bars;p.bars=applyHistoryRange(p,entry.bars);p.priceTick=entry.quote?.price_tick ?? p.priceTick;p.quote=entry.quote;p.dataNote=entry.note||'';
    if(p.restoreRange && p.bars.length){
      const {first,last}=p.restoreRange;
      const start=p.bars.findIndex(b=>b.ts>=first);
      let end=p.bars.findIndex(b=>b.ts>last);if(end<0)end=p.bars.length;
      if(start>=0 && end>start){p.count=end-start;p.offset=p.bars.length-end}
      p.restoreRange=null;
    }
    if(p.follow)p.offset=0;
    mark(p);p.schedule();
  }
  const old=page?.archiveId?null:seriesCache.get(key);
  const progress=seriesProgress(p,id,key,symbol);
  if(old && !p.bars.length)show(old);
  progress.begin();
  if(symbol.startsWith('@spread:')&&!p.bars.length)p.dataNote='正在加载两个合约的历史行情';
  mark(p);p.loading=true;
  try{
    const entry=await readSeries(symbol,period,days,()=>!p.dead&&!p.el.hidden&&!p.replay&&p.request===id,dates,progress.source);
    if(id!==p.request||p.dead||p.replay)return;
    p.quoteFailed=false;show(entry);progress.finish(entry);refreshOverlayPeriods(p);
  }catch(e){if(id===p.request){p.quoteFailed=true;mark(p);progress.fail(e)}}
  finally{if(id===p.request){p.loading=false;if(p.config?.mergeLayers?.length)p.schedule()}}
}
const storage=location.pathname.endsWith('/baseline/desk.html') && new URLSearchParams(location.search).has('fixed')?'quant-expiry-v1':'structure-reminder-v1';
function newConfig(name){
  return {name,id:crypto.randomUUID(),layout:'1',mode:'kline',days:model.defaultDays||'1',charts:[]};
}
const model=archiveViewer?{pages:[{...archiveViewer.page,archiveId:'viewer',manualName:true}],current:archiveViewer.page.id,
  crosshairSync:archiveViewer.crosshairSync,timeValueVersion:1}:JSON.parse(localStorage.getItem(storage)||'null')||{pages:[],current:null};
if(archiveViewer){
  archiveMemory.set('viewer',archiveViewer);
  document.body.classList.add('sr-offline-archive');
  const scale=(archiveViewer.fontScale||100)/100;
  document.documentElement.style.zoom=String(scale);
  document.documentElement.style.setProperty('--lg-zoom',String(scale));
}
// Old distance-series view bounds must not hide the new time-value history.
if(model.timeValueVersion!==1){
  for(const item of model.pages){
    for(const chart of [...(item.charts||[]),...(item.modeCharts?.otm||[])]){
      if(chart?.symbol?.startsWith('@otm:')){delete chart.view;delete chart.range}
    }
  }
  model.timeValueVersion=1;
}
let page, restoring=false, ruleList=[], notifications=[];
const triggeredLines=new Map();
let observedEvents=null;
function eventLineId(event){return event.id.replace(/\|(near|fast|touch)$/, '');}
function lineTriggered(p,line){return triggeredLines.has(page.id+'|'+panels.indexOf(p)+'|'+ruleId(p,line));}
function clearChartAlerts(p){
  const prefix=page.id+'|'+panels.indexOf(p)+'|';
  for(const id of triggeredLines.keys())if(id.startsWith(prefix))triggeredLines.delete(id);
  p.schedule();
}
let layoutSaveTimer;
function persist(){
  if(archiveViewer)return;
  localStorage.setItem(storage,JSON.stringify(model));
  if(new URLSearchParams(location.search).has('lg')){
    clearTimeout(layoutSaveTimer);
    layoutSaveTimer=setTimeout(()=>fetch('/api/workspace-layout',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(model)}).catch(()=>{}),300);
  }
}
const viewKeys=['fit','count','offset','yScale','yShift','autoY','follow','yBounds'];
function savePage(){
  if(restoring||!page)return;
  page.layout=workspace.dataset.layout;
  panels.forEach((p,i)=>{
    const c=p.config;if(!c)return;
    Object.assign(c,{symbol:p.symbol,period:periodOf(p),days:p.el.querySelector('.days').value,
      current:p.el.querySelector('.current-period').checked,
      overlays:[...p.el.querySelectorAll('.overlay-periods input[value]:checked')].map(x=>x.value)});
    if(!p.replay)c.view=Object.fromEntries(viewKeys.map(k=>[k,p[k]]));
    if(!p.replay && p.bars.length){
      const v=viewInfo(p);
      c.range=p.fit||p.follow?null:{first:p.bars[v.start].ts,last:p.bars[v.end-1].ts};
    }
    page.charts[i]=c;
  });persist();
}
function button(parent,label,fn){
  const el=document.createElement('button');el.textContent=label;parent.append(el);el.onclick=fn;return el;
}
function section(label){
  const el=document.createElement('section');menu.append(el);
  if(label){const title=document.createElement('div');title.textContent=label;el.append(title)}
  return el;
}
function openMenu(title){
  menu.replaceChildren();const head=document.createElement('h3');head.textContent=title;menu.append(head);
  if(!menu.open)menu.showModal();
}
menu.onclick=e=>{if(e.target===menu && (e.offsetX<0||e.offsetY<0||e.offsetX>menu.clientWidth||e.offsetY>menu.clientHeight))menu.close()};
function done(){button(section(),'完成',()=>menu.close())}
const pageGroupColors=['#9a7130','#32699a','#377d67','#a84c43','#7b5b91'];
let draggedPageTab=null;
function pageGroup(item){
  return item&&(model.pageGroups||[]).find(group=>group.id===item.groupId);
}
const pinnedPageId=storage==='quant-expiry-v1'?'expiry':null;
function isPinnedPage(item){return pinnedPageId!==null&&item?.id===pinnedPageId}
function pageBlocks(){
  const blocks=[],groups=new Map();
  for(const item of model.pages){
    const group=pageGroup(item);
    if(!group){blocks.push({pages:[item]});continue}
    if(!groups.has(group.id)){
      const block={group,pages:[]};
      groups.set(group.id,block);blocks.push(block);
    }
    groups.get(group.id).pages.push(item);
  }
  return blocks;
}
function savePageTabs(reveal=false){
  const blocks=pageBlocks();
  model.pages=blocks.flatMap(block=>block.pages);
  model.pageGroups=blocks.flatMap(block=>block.group?[block.group]:[]);
  persist();tabs();renderInspector();
  if(reveal)revealPageTab();
}
function revealPageTab(){
  const nav=document.querySelector('#tabs');
  const selected=nav.querySelector('.page-tab.selected')||nav.querySelector('.page-group-current');
  selected?.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant',container:'nearest'});
}
function activatePageTab(item){
  const group=pageGroup(item);
  if(group)group.collapsed=false;
  if(item!==page)switchPage(item);
  else savePageTabs(true);
}
function editPageGroup(group,item){
  openMenu(group?'编辑页面组':'新建页面组');
  const form=element(section(),'form',undefined,'sr-row');
  const name=element(form,'input');name.placeholder='组名';name.setAttribute('aria-label','组名');
  name.required=true;name.maxLength=80;name.value=group?.name||'';
  const color=element(form,'select');color.setAttribute('aria-label','组颜色');
  ['赭色','蓝色','绿色','红色','紫色'].forEach((label,i)=>color.add(new Option(label,pageGroupColors[i])));
  color.value=group?.color||pageGroupColors[(model.pageGroups?.length||0)%pageGroupColors.length];
  const save=element(form,'button','保存');save.type='submit';
  form.onsubmit=event=>{
    event.preventDefault();
    const title=name.value.trim();
    if(!title){name.focus();return}
    if(group){group.name=title;group.color=color.value}
    else{
      const created={id:crypto.randomUUID(),name:title,color:color.value,collapsed:false};
      (model.pageGroups??=[]).push(created);
      item.groupId=created.id;
    }
    menu.close();savePageTabs(true);
  };
  button(section(),'取消',()=>menu.close());name.focus();
}
function pageTabMenu(item){
  if(isPinnedPage(item))return;
  openMenu(item.name);
  const row=section(),group=pageGroup(item);
  button(row,'重命名页面',()=>{
    const name=prompt('页面名称',item.name)?.trim();
    if(name){item.name=name;item.manualName=true;menu.close();savePageTabs(true)}
  });
  button(row,'加入新组',()=>editPageGroup(null,item));
  for(const target of pageBlocks().map(block=>block.group).filter(group=>group&&group!==pageGroup(item))){
    button(row,'移到 '+target.name,()=>{
      model.pages.splice(model.pages.indexOf(item),1);
      const last=model.pages.findLastIndex(candidate=>candidate.groupId===target.id);
      item.groupId=target.id;
      model.pages.splice(last+1,0,item);
      target.collapsed=false;menu.close();savePageTabs(true);
    });
  }
  if(group)button(row,'移出组',()=>{delete item.groupId;menu.close();savePageTabs(true)});
  done();
}
function groupTabMenu(group){
  openMenu(group.name);
  button(section(),'编辑组名和颜色',()=>editPageGroup(group));
  button(section(),'解散组',()=>{
    for(const item of model.pages)if(item.groupId===group.id)delete item.groupId;
    menu.close();savePageTabs(true);
  });
  done();
}
function pageMotionRects(surface,includePreview=false){
  return new Map([...surface.querySelectorAll('[data-page-motion]')].map(node=>{
    const {left,top}=node.getBoundingClientRect();
    const translate=includePreview&&node.classList.contains('page-drop-shift')?getComputedStyle(node.firstElementChild).translate:'none';
    const [x,y]=translate.split(' ').map(value=>parseFloat(value)||0);
    return [node.dataset.pageMotion,{left:left+x,top:top+(y||0)}];
  }));
}
function animatePageMotion(surface,previous){
  if(matchMedia('(prefers-reduced-motion: reduce)').matches)return;
  const current=pageMotionRects(surface);
  for(const node of surface.querySelectorAll('[data-page-motion]')){
    const id=node.dataset.pageMotion,old=previous.get(id),next=current.get(id);
    if(!old||!next)continue;
    let x=old.left-next.left,y=old.top-next.top;
    const parent=node.parentElement.closest('[data-page-motion]');
    if(parent){
      const oldParent=previous.get(parent.dataset.pageMotion),newParent=current.get(parent.dataset.pageMotion);
      if(oldParent&&newParent){x-=oldParent.left-newParent.left;y-=oldParent.top-newParent.top}
    }
    if(Math.abs(x)+Math.abs(y)>1)node.animate(
      [{transform:'translate('+x+'px,'+y+'px)'},{transform:'none'}],
      {duration:190,easing:'cubic-bezier(.2,.75,.25,1)'}
    );
  }
}
function clearPageDropPreview(surface){
  for(const node of surface.querySelectorAll('.page-drop-target,.page-drop-shift')){
    node.classList.remove('page-drop-target','page-drop-after','page-drop-shift');
    node.style.removeProperty('--page-drop-offset');
  }
}
function previewPageDrop(node,after,vertical){
  const {node:origin,surface}=draggedPageTab;
  clearPageDropPreview(surface);
  node.classList.add('page-drop-target');
  node.classList.toggle('page-drop-after',after);
  if(origin.parentElement!==node.parentElement||!origin.classList.contains('page-sort-item')||!node.classList.contains('page-sort-item'))return;
  const siblings=[...node.parentElement.children].filter(child=>child.classList.contains('page-sort-item'));
  const from=siblings.indexOf(origin),to=siblings.indexOf(node);
  const rect=origin.getBoundingClientRect();
  const gap=vertical?2:3;
  const offset=(vertical?rect.height:rect.width)+gap;
  for(const [index,sibling] of siblings.entries()){
    const movingLeft=from>to&&index>=to+Number(after)&&index<from;
    const movingRight=from<to&&index>from&&index<=to-Number(!after);
    if(!movingLeft&&!movingRight)continue;
    sibling.classList.add('page-drop-shift');
    sibling.style.setProperty('--page-drop-offset',(movingLeft?offset:-offset)+'px');
  }
}
function positionPageDragPreview(event){
  const drag=draggedPageTab;
  if(!drag)return;
  const ghost=drag.ghost;
  const padding=10,scale=drag.scale;
  const x=event.clientX+padding+ghost.offsetWidth*scale>innerWidth
    ?event.clientX-padding-ghost.offsetWidth*scale:event.clientX+padding;
  const y=event.clientY+padding+ghost.offsetHeight*scale>innerHeight
    ?event.clientY-padding-ghost.offsetHeight*scale:event.clientY+padding;
  ghost.style.transform='translate3d('+Math.max(0,x)/scale+'px,'+Math.max(0,y)/scale+'px,0)';
}
function endPageDrag(){
  const drag=draggedPageTab;
  if(!drag)return;
  draggedPageTab=null;
  drag.ghost.remove();
  drag.node.classList.remove('page-drag-origin');
  clearPageDropPreview(drag.surface);
  document.removeEventListener('dragover',positionPageDragPreview,true);
}
function pageTabDrop(node,source,targetBlock,targetPage,refreshSearch){
  if(isPinnedPage(targetPage))return;
  const vertical=!!refreshSearch;
  const surface=node.closest(vertical?'.page-search-list':'#tabs');
  const afterPointer=event=>{
    const rect=node.getBoundingClientRect();
    return vertical?event.clientY>rect.top+rect.height/2:event.clientX>rect.left+rect.width/2;
  };
  node.draggable=true;
  node.ondragstart=event=>{
    event.stopPropagation();endPageDrag();
    const ghost=element(vertical?menu:document.body,'div',source.name,'page-drag-ghost');
    ghost.setAttribute('aria-hidden','true');
    const group=targetBlock.group;
    if(group)ghost.style.setProperty('--page-preview-color',group.color);
    const scale=parseFloat(getComputedStyle(document.documentElement).zoom)||1;
    ghost.style.minWidth=Math.min(170,node.getBoundingClientRect().width/scale)+'px';
    draggedPageTab={source,node,surface,preview:null,ghost,scale};
    node.classList.add('page-drag-origin');
    const transparent=document.createElement('canvas');
    transparent.width=transparent.height=1;
    event.dataTransfer.effectAllowed='move';event.dataTransfer.setData('text/plain',source.id);
    event.dataTransfer.setDragImage(transparent,0,0);
    positionPageDragPreview(event);
    document.addEventListener('dragover',positionPageDragPreview,true);
  };
  node.ondragend=endPageDrag;
  node.ondragover=event=>{
    const drag=draggedPageTab;
    if(!drag||drag.surface!==surface)return;
    event.preventDefault();event.stopPropagation();
    if(drag.source===source){clearPageDropPreview(surface);drag.preview=null;return}
    event.dataTransfer.dropEffect='move';
    const after=afterPointer(event);
    if(drag.preview?.node===node&&drag.preview.after===after)return;
    previewPageDrop(node,after,vertical);
    drag.preview={node,after};
  };
  node.ondragleave=event=>{
    if(!draggedPageTab||node.contains(event.relatedTarget)||surface.contains(event.relatedTarget))return;
    clearPageDropPreview(surface);draggedPageTab.preview=null;
  };
  node.ondrop=event=>{
    const drag=draggedPageTab;
    if(!drag||drag.surface!==surface||drag.source===source)return;
    event.preventDefault();event.stopPropagation();
    const dragged=drag.source,after=afterPointer(event);
    const previous=pageMotionRects(surface,true);
    endPageDrag();
    const blocks=pageBlocks();
    const from=blocks.find(block=>block.group===dragged||block.pages.includes(dragged));
    const target=blocks.find(block=>block.pages[0]===targetBlock.pages[0]);
    if(!from||!target)return;
    if(from.group===dragged){
      if(from===target)return;
      blocks.splice(blocks.indexOf(from),1);
      blocks.splice(blocks.indexOf(target)+Number(after),0,from);
    }else{
      from.pages.splice(from.pages.indexOf(dragged),1);
      if(target.group){
        dragged.groupId=target.group.id;
        const index=targetPage?target.pages.indexOf(targetPage)+Number(after):target.pages.length;
        target.pages.splice(index,0,dragged);
        if(!vertical)target.group.collapsed=false;
      }else{
        delete dragged.groupId;
        blocks.splice(blocks.indexOf(target)+Number(after),0,{pages:[dragged]});
      }
    }
    model.pages=blocks.flatMap(block=>block.pages);
    savePageTabs(!vertical);
    refreshSearch?.();
    animatePageMotion(surface,previous);
  };
}
function renderPageTab(parent,item,block){
    const tab=element(parent,'span',undefined,'page-tab page-sort-item');
    tab.dataset.pageMotion=item.id;
    tab.classList.toggle('selected',item===page);
    const label=button(tab,item.name,()=>activatePageTab(item));
    label.className='page-tab-name';label.title=item.name;
    label.classList.toggle('active',item===page);
    tab.oncontextmenu=event=>{if(!archiveViewer){event.preventDefault();pageTabMenu(item)}};
    label.onkeydown=event=>{if(!archiveViewer&&event.shiftKey&&event.key==='F10'){event.preventDefault();pageTabMenu(item)}};
    if(isPinnedPage(item)){
      tab.classList.add('pinned-page');
      label.title=item.name+' · 默认页';
      return;
    }
    if(!archiveViewer)pageTabDrop(tab,item,block,item);
    const close=button(tab,'×',async()=>{
      close.disabled=true;
      try{
        await queuePageDeletion(()=>deletePageWithUndo([item.id]));
      }catch(error){close.disabled=false;openMenu('删除未完成');section(error.message);done()}
    });
    close.className='page-tab-close';close.title='删除 '+item.name;close.setAttribute('aria-label',close.title);
}
function tabs(){
  const nav=document.querySelector('#tabs'),scroll=nav.scrollLeft;
  nav.replaceChildren();
  for(const item of model.pages)if(!item.manualName&&!item.multiProduct)item.name=pageLabel(item);
  for(const block of pageBlocks()){
    const {group,pages}=block;
    if(!group){renderPageTab(nav,pages[0],block);continue}
    const cluster=element(nav,'span',undefined,'page-group');
    cluster.dataset.pageMotion=group.id;
    cluster.style.setProperty('--page-group-color',group.color);
    const title=button(cluster,group.name,()=>{
      group.collapsed=!group.collapsed;savePageTabs(true);
    });
    title.className='page-group-name';
    title.title=group.name+' · '+pages.length+' 页';
    title.setAttribute('aria-expanded',String(!group.collapsed));
    title.classList.toggle('page-group-current',group.collapsed&&pages.includes(page));
    title.oncontextmenu=event=>{event.preventDefault();groupTabMenu(group)};
    title.onkeydown=event=>{if(event.shiftKey&&event.key==='F10'){event.preventDefault();groupTabMenu(group)}};
    pageTabDrop(title,group,block);
    if(!group.collapsed)for(const item of pages)renderPageTab(cluster,item,block);
  }
  nav.scrollLeft=scroll;
}
function openPageSearch(){
  openMenu('搜索页面');
  const input=element(section(),'input',undefined,'page-search-input');
  input.type='search';input.placeholder='搜索页面或组名';input.setAttribute('aria-label','搜索页面或组名');
  const list=element(section(),'div',undefined,'page-search-list');
  let matches=[];
  function choose(item){menu.close();activatePageTab(item)}
  function render(){
    const scroll=list.scrollTop;
    const expanded=new Map([...list.querySelectorAll('details')].map(details=>[details.dataset.pageMotion,details.open]));
    list.replaceChildren();matches=[];
    const term=input.value.trim().toLocaleLowerCase();
    for(const block of pageBlocks()){
      const {group,pages}=block;
      const filtered=pages.filter(item=>item.name.toLocaleLowerCase().includes(term)||group?.name.toLocaleLowerCase().includes(term));
      if(!filtered.length)continue;
      matches.push(...filtered);
      let container=list;
      if(group){
        container=element(list,'details');
        container.dataset.pageMotion=group.id;
        container.open=!!term||(expanded.get(group.id)??!group.collapsed);
        const title=element(container,'summary',group.name);
        title.style.color=group.color;
        pageTabDrop(title,group,block,null,render);
      }
      for(const item of filtered){
        const wrapper=element(container,'div',undefined,'page-search-item page-sort-item');
        wrapper.dataset.pageMotion=item.id;
        const row=button(wrapper,item.name,()=>choose(item));
        pageTabDrop(wrapper,item,block,item,render);
        if(item===page)row.setAttribute('aria-current','page');
      }
    }
    if(!matches.length)element(list,'p',term?'没有匹配的页面':'暂无页面');
    list.scrollTop=scroll;
  }
  input.oninput=render;
  input.onkeydown=event=>{
    if(event.key==='Enter'&&!event.isComposing&&matches.length){event.preventDefault();choose(matches[0])}
  };
  render();input.focus();
}
function switchPage(next,reveal=true){
  const group=pageGroup(next);
  if(reveal&&group)group.collapsed=false;
  savePage();restoring=true;
  if(syncView)syncToggle(syncView.owner);
  for(const p of [...panels])destroyPanel(p);
  page=next||null;model.current=page?.id||null;if(page){layout(page.layout);panels.forEach(setup)}restoring=false;
  tabs();if(page)savePage();else persist();document.dispatchEvent(new Event('sr-page'));
  revealPageTab();
}
let productNames=archiveViewer?.productNames||{};
if(!archiveViewer)fetch('/api/product-names').then(r=>r.json()).then(names=>{
  productNames=names;panels.forEach(mark);
}).catch(()=>{});
function mark(p){
  if(!p.badge||p.tool)return;
  const derived=DerivedSeries.parse(p.symbol);
  if(p.priceStatus)p.priceStatus.hidden=!derived;
  if(derived){
    const latest=p.quote?.last_price;
    const historical=p.replay||page?.archiveId||p.quote?.expired||(p.config.otmDates&&!historyIncludesToday(p.config.otmDates));
    const last=p.bars.at(-1);
    const stamp=quoteStamp(p.quote);
    const age=Date.now()/1000-stamp;
    const fresh=!historical&&!p.quoteFailed&&Number.isFinite(latest)&&age>=-2&&age<=60;
    const mock=window.quantSimulation===true;
    const status=p.replay?'回放':mock?'模拟':p.quoteFailed?'更新失败':historical?'历史':fresh?'实时':stamp?'报价未更新':'等待同步';
    const useQuote=!historical&&Number.isFinite(latest)&&stamp;
    const price=useQuote?latest:last?.close;
    const time=useQuote?stamp:last?.ts;
    const priceLabel=mock||fresh?'当前':historical?'收盘':useQuote?'上次报价':'末根收盘';
    p.priceStatus.textContent=status+(Number.isFinite(price)?' · '+priceLabel+' '+Number(price.toFixed(5)):'')+
      (time?' · '+new Date(time*1000).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false}):'');
    p.priceStatus.title=p.priceStatus.textContent;
    p.priceStatus.classList.toggle('fresh',fresh);
    p.badge.textContent=DerivedSeries.label(p.symbol)+' · '+supportPeriodLabels[periodOf(p)]+(p.replay?' · 历史预览':'');
    p.badge.title=p.badge.textContent;
    let summary=p.el.querySelector('.derived-history-summary');
    if(!summary){summary=document.createElement('div');summary.className='derived-history-summary';p.el.querySelector('.chart-wrap').append(summary)}
    const values=p.bars.map(b=>b.close),lo=Math.min(...values),hi=Math.max(...values);
    summary.textContent=derived.overlay?(values.length?'历史 '+values.length+' 点 · P / C / 合计':'暂无时间对齐的历史点'):values.length?'历史 '+values.length+' 点 · 范围 '+Number(lo.toFixed(5))+' ～ '+Number(hi.toFixed(5))+(hi===lo?' · 所选历史区间数值相同':''):'暂无时间对齐的历史点';
    if(latest!=null)summary.textContent=(derived.overlay?'当前合计 ':'当前 ')+Number(latest.toFixed(5))+' · '+p.quote.datetime+' · '+summary.textContent;
    if(!values.length)summary.textContent='';
    if(p.config.otmDates&&values.length)summary.textContent+=' · '+dateRangeLabel(p.config.otmDates)+(p.dataNote?' · '+p.dataNote:'');
    return;
  }
  p.el.querySelector('.derived-history-summary')?.remove();
  if(chartMode(p)!=='kline'&&!p.symbol){p.badge.textContent='选择此图后点击配置'+(chartMode(p)==='otm'?'虚值组合':'价差');return}
  const match=p.symbol?.match(/^([A-Z]+)\.([A-Za-z]+)/);
  const name=match&&productNames[match[1]]?.[match[2].toLowerCase()];
  p.badge.textContent=(p.symbol?(p.symbol+(name?' · '+name:'')):'选择合约')+' · '+supportPeriodLabels[periodOf(p)];
  p.badge.title=p.badge.textContent;
}
function onContract(p){
  if(!p.config)return;
  p.tool=null;p.first=null;p.config.symbol=p.symbol;
  p.dynamicHits=[];p.geometry=null;p.restoreRange=null;p.el.querySelector(".symbol").textContent=DerivedSeries.label(p.symbol)||"选择合约";
  if(p===panels[0] && p.symbol){if(!page.manualName&&!page.multiProduct)page.name=pageLabel(page,p.symbol);tabs()}
  mark(p);
}
function picker(p){
  if(chartMode(p)!=='kline'){configureDerived(p);return}
  menu.close();p.el.querySelector('.choose').click();
  if(panels[0].symbol && p!==panels[0]){
    p.el.querySelector('.contract-search-input').value=panels[0].symbol;search(p);
  }
}
function chooseSettings(p){
  if(chartMode(p)!=='kline'){configureDerived(p);return}
  openMenu(p.symbol||'图表设置');const periods=section('K 线周期');
  for(const [value,label] of Object.entries(supportPeriodLabels)){
    button(periods,label,()=>{const el=p.el.querySelector('.period');el.value=value;el.onchange();savePage();chooseSettings(p)}).classList.toggle('active',periodOf(p)===value);
  }
  const layers=section('Dynamic 叠加周期');
  for(const input of p.el.querySelectorAll('.overlay-periods input')){
    button(layers,input.classList.contains('current-period')?'随本图':supportPeriodLabels[input.value],()=>{
      input.checked=!input.checked;p.schedule();refreshOverlayPeriods(p);savePage();chooseSettings(p)
    }).classList.toggle('active',input.checked);
  }
  const actions=section();
  const view=section('视图');
  const range=p.el.querySelector('.days'), copy=range.cloneNode(true);copy.value=range.value;
  view.append(copy);copy.onchange=()=>{range.value=copy.value;range.onchange();savePage()};
  for(const [selector,label] of [['.fit','显示全部'],['.auto','自动纵轴'],['.follow','跟随最新']])
    button(view,label,()=>{p.el.querySelector(selector).click();savePage();chooseSettings(p)});
  const lines=[...(p.config.lines||[]).filter(l=>l.symbol===p.symbol),...(p.dynamicHits||[]).map(l=>({...l,dynamic:true,symbol:p.symbol,a:{ts:0,price:l.price}}))];
  if(lines.length)button(actions,'管理线位',()=>lineMenu(p,lines));
  button(actions,'选择合约' ,()=>picker(p));
  for(const [label,tool] of [['水平线','horizontal'],['两点线','trend'],['按价格提醒','alarm']])
    button(actions,label,()=>startTool(p,tool));
  if(p.config.ignored.length)button(actions,'恢复忽略的区域',()=>{p.config.ignored=[];savePage();p.schedule();chooseSettings(p)});
  done();
}
function panelsMenu(){
  openMenu(page.name+' · 控制面板');
  button(section(),'提醒中心',center);
  panels.filter(p=>!p.el.hidden).forEach((p,i)=>{
    const row=section((i?'附图 '+i:'主图')+' · '+(p.symbol||'空'));
    button(row,'设置',()=>chooseSettings(p));button(row,'选合约',()=>picker(p));
    if(i&&panels[0].symbol)button(row,'使用主图合约',()=>{p.request++;p.symbol=panels[0].symbol;p.bars=[];p.allBars=[];p.overlayData={};p.yBounds=null;onContract(p);refresh(p);savePage();chooseSettings(p)});
  });if(panels[0].symbol)button(section(),'批量部署附图',deploy);
  button(section(),'保存布局预设',()=>{
    model.template={tree:structuredClone(page.tree),layout:page.layout,charts:panels.map(p=>({period:periodOf(p),overlays:[...p.el.querySelectorAll('.overlay-periods input[value]:checked')].map(x=>x.value),same:p.symbol===panels[0].symbol}))};
    persist();menu.close();
  });
  if(!isPinnedPage(page))button(section(),'删除本页',deletePage);
  done();
}
function setup(p,i){
  if(p.badge)return;
  const c=p.config=page.charts[i]||{lines:[],ignored:[]};
  if(!Array.isArray(c.lines))c.lines=[];
  if(!Array.isArray(c.ignored))c.ignored=[];
  if(!Array.isArray(c.trendMarkers))c.trendMarkers=[];
  const q=s=>p.el.querySelector(s);
  if(c.period && ![...q('.period').options].some(option=>option.value===String(c.period)) && supportPeriodLabels[c.period])
    q('.period').add(new Option(supportPeriodLabels[c.period],c.period));
  p.symbol=c.symbol||'';q('.symbol').textContent=DerivedSeries.label(p.symbol)||'选择合约';
  q('.period').value=c.period||'60';q('.test-method').value='dynamic';
  const days=page.days||'1';if(days!=='365')q('.days').add(new Option(days,days,true,true));
  q('.current-period').checked=c.current===true && (c.dynamicChosen===true || !!c.overlays?.length);
  for(const el of p.el.querySelectorAll('.overlay-periods input[value]'))el.checked=(c.overlays||[]).includes(el.value);
  updateDateChoice(p);
  p.restoreRange=c.range;Object.assign(p,c.view||{});
  p.mergeViewport=c.mergeViewport;p.mergeY=c.mergeY;p.mergeAxis=c.mergeAxis;if(DerivedSeries.parse(p.symbol)&&!c.view)p.autoY=true;updateButtons(p);
  p.chartHeading=element(q('.chart-wrap'),'div',undefined,'sr-chart-heading');
  p.priceStatus=element(p.chartHeading,'span',undefined,'sr-price-status');
  p.badge=element(p.chartHeading,'span',undefined,'watermark');
  element(p.chartHeading,'span','Merge','sr-merge-heading');mark(p);
  q('.test').onclick=()=>chooseSettings(p);
  q('.choose').onclick=()=>contractDesk(p);

  p.canvas.addEventListener('contextmenu',e=>{e.preventDefault();if(archiveViewer)return;
    if(!palette.hidden){
      if(paletteOwner){paletteOwner.tool=null;paletteOwner.first=null;paletteOwner.highlight=null;paletteOwner.schedule()}
      palette.hidden=true;paletteOwner=null;return;
    }
    if(syncView){syncView.owner.el.classList.remove('sync-owner');syncView=null;savePage();return}
    showPalette(p,e.clientX,e.clientY);
  });
  p.canvas.addEventListener('pointerdown',e=>{
    if(e.button!==0)return;
    clearChartAlerts(p);
    const pt=pointAt(p,e);if(!pt)return;
    if(p.tool){e.stopImmediatePropagation();e.preventDefault();finishTool(p,pt);return}
  },true);
  p.canvas.addEventListener('click',e=>{
    if(p.justDrew){p.justDrew=false;return}
    if(!p.tool&&!syncView&&e.detail===1 && p.pointerStart && Math.hypot(e.clientX-p.pointerStart.x,e.clientY-p.pointerStart.y)<4){
      const point=canvasPointer(p.canvas,e),hits=hitsAt(p,point.y,point.x);if(hits.length)showPalette(p,e.clientX,e.clientY);
    }
  });
  p.canvas.addEventListener('pointerdown',e=>p.pointerStart={x:e.clientX,y:e.clientY});
  p.el.addEventListener('change',()=>{mark(p);savePage()});
  if(p.symbol||p.config.mergeLayers?.length)refresh(p);
}
function resetSplits(){
  if(!workspace.querySelector('.split'))return;
  for(const p of panels)workspace.append(p.el);
  workspace.querySelectorAll('.split').forEach(el=>el.remove());
}
function freeLayout(){
  if(syncView)syncToggle(syncView.owner);
  resetSplits();
  page.tree??=0;
  const shown=new Set();
  function build(node){
    if(typeof node==='number'){
      while(panels.length<=node)createPanel();
      shown.add(node);return panels[node].el;
    }
    const pair=document.createElement('div');pair.className='split';
    pair.style.flexDirection=node.axis;pair.append(build(node.a),build(node.b));return pair;
  }
  workspace.dataset.layout='free';workspace.append(build(page.tree));
  panels.forEach((p,i)=>{const hidden=p.el.hidden;p.el.hidden=!shown.has(i);
    if(!p.el.hidden){p.schedule();if(hidden&&p.symbol)refresh(p)}});
  document.querySelector('#layout-select').value='free';
}
function rememberSplit(){
  const history=page.splitHistory??=[];history.push(structuredClone(page.tree));if(history.length>40)history.shift();
}
function splitControls(parent,p){
  for(const [label,axis] of [['上下平分','column'],['左右平分','row']])button(parent,label,()=>{splitPanel(p,axis);palette.hidden=true;renderInspector()});
  function update(tree){page.tree=tree;freeLayout();panels.forEach(setup);savePage();palette.hidden=true;renderInspector()}
  button(parent,'回退',()=>update(page.splitHistory.pop())).disabled=!page.splitHistory?.length;
  button(parent,'重置为单图',()=>{rememberSplit();update(0)}).disabled=page.tree===0;
}
function splitPanel(p,axis){
  if(page.layout==='1'){page.tree=0;page.layout='free'}
  const id=panels.indexOf(p);
  function nextIndex(n){return typeof n==='number'?n:Math.max(nextIndex(n.a),nextIndex(n.b))}
  const fresh=nextIndex(page.tree)+1;
  function replace(n){
    if(typeof n==='number')return n===id?{axis,a:id,b:fresh}:n;
    return {...n,a:replace(n.a),b:replace(n.b)};
  }
  rememberSplit();page.tree=replace(page.tree);menu.close();freeLayout();panels.forEach(setup);savePage();
}
const layoutSelect=document.querySelector('#layout-select');
layoutSelect.onchange=()=>{layout(layoutSelect.value);panels.forEach(setup);savePage()};
function syncOthers(owner){
  const v=viewInfo(owner);if(!v)return;
  const first=owner.bars[v.start].ts,last=owner.bars[v.end-1].ts+Math.max(.001,Number(periodOf(owner)));
  for(const p of panels){
    if(p===owner||p.el.hidden||!p.bars.length)continue;
    const start=p.bars.findIndex(b=>b.ts+Math.max(.001,Number(periodOf(p)))>first);
    let end=p.bars.findIndex(b=>b.ts>=last);if(end<0)end=p.bars.length;
    if(start<0||end<=start)continue;
    p.fit=false;p.count=end-start;p.offset=p.bars.length-end;p.autoY=true;p.yScale=owner.yScale;p.yShift=owner.yShift;updateButtons(p);p.schedule();
  }
}
function linePrice(line,t){
  const {a,b}=line;return b?a.price+(t-a.ts)*(b.price-a.price)/(b.ts-a.ts):a.price;
}
function canvasPointer(canvas,event){
  const rect=canvas.getBoundingClientRect();
  return {x:(event.clientX-rect.left)*canvas.clientWidth/(rect.width||1),
          y:(event.clientY-rect.top)*canvas.clientHeight/(rect.height||1)};
}
function crosshairX(isOwner,cursor,left,pw,index,cw){
  return isOwner&&cursor ? Math.max(left,Math.min(left+pw,cursor.x)) : left+(index+.5)*cw;
}
function timeIndex(bars,time,period){
  const last=bars.length-1;
  if(time<bars[0].ts)return (time-bars[0].ts)/period;
  if(time>=bars[last].ts)return last+(time-bars[last].ts)/period;
  let lo=0,hi=last;
  while(lo+1<hi){const mid=(lo+hi)>>1;if(bars[mid].ts<=time)lo=mid;else hi=mid}
  return lo+(time-bars[lo].ts)/(bars[hi].ts-bars[lo].ts||1);
}
function chartX(g,time){
  if(g.timeX)return g.timeX(time);
  const bars=g.bars??g.view;
  const index=g.anchors?.get(time)??timeIndex(bars,time,g.period||1);
  const spacing=g.pw*(g.fraction??1)/g.view.length;
  return g.left+(index-(g.start??0)+.5)*spacing;
}
function anchorGeometry(p,g){
  const bars=g.bars,period=Number(periodOf(p))||1,key=p.symbol+'|'+periodOf(p);
  const old=p.anchorFrame;
  const overlaps=old?.key===key&&old.bars[0].ts<=bars[0].ts&&bars[0].ts<=old.bars.at(-1).ts;
  const shift=overlaps?timeIndex(old.bars,bars[0].ts,period):0;
  const anchors=new Map();
  for(const line of p.config?.lines||[]){
    if(line.symbol!==p.symbol||!line.b)continue;
    for(const {ts} of [line.a,line.b]){
      const previous=overlaps&&old.anchors.has(ts);
      anchors.set(ts,previous&&ts<bars[0].ts?old.anchors.get(ts)-shift:timeIndex(bars,ts,period));
    }
  }
  p.anchorFrame={key,bars,anchors};
  g.anchors=anchors;g.period=period;
}
function linePixels(l,g){
  const y=g.yy(l.a.price);
  if(!l.b)return [g.left,y,g.left+g.pw,y];
  const ax=chartX(g,l.a.ts),bx=chartX(g,l.b.ts),by=g.yy(l.b.price);
  if(ax===bx)return [ax,g.top,ax,g.top+g.ph];
  const slope=(by-y)/(bx-ax),right=g.left+g.pw;
  return [g.left,y+(g.left-ax)*slope,right,y+(right-ax)*slope];
}
function drawUserLines(p,ctx,g){
  if(!g.timeX)anchorGeometry(p,g);
  p.geometry=g;
  function stroke(coords){
    ctx.beginPath();ctx.moveTo(coords[0],coords[1]);ctx.lineTo(coords[2],coords[3]);ctx.stroke();
  }
  ctx.save();ctx.strokeStyle='#536986';ctx.lineWidth=1.5;
  const displayLines=[...(p.config?.lines||[]),...(p.dynamicList||[]).filter(l=>p.dynamicHits?.some(hit=>hit.id===l.id))];
  for(const l of displayLines){
    if(l.symbol!==p.symbol||l.hidden)continue;
    ctx.lineWidth=1.5;
    const coords=linePixels(l,g);
    const rules=linkedRules(p,l);
    if(rules.some(rule=>rule.mode!=='touch') && !DerivedSeries.parse(p.symbol) && Number.isFinite(p.priceTick) && p.priceTick>0){
      // 阴影边界从实际绘制的中心线取价，避免盘中间断造成 K 线索引与时间比例不一致。
      const priceAtY=y=>g.hi-(y-g.top)*(g.hi-g.lo)/g.ph;
      const leftPrice=priceAtY(coords[1]),rightPrice=priceAtY(coords[3]);
      function shade(rule,multiplier,color,border){
        const band=price=>Math.max(p.priceTick*2,Math.abs(price)*rule.pct/100)*multiplier;
        const leftBand=band(leftPrice),rightBand=band(rightPrice);
        ctx.fillStyle=color;ctx.beginPath();
        ctx.moveTo(g.left,g.yy(leftPrice+leftBand));
        ctx.lineTo(g.left+g.pw,g.yy(rightPrice+rightBand));
        ctx.lineTo(g.left+g.pw,g.yy(rightPrice-rightBand));
        ctx.lineTo(g.left,g.yy(leftPrice-leftBand));ctx.closePath();ctx.fill();
        ctx.save();ctx.strokeStyle=border;ctx.lineWidth=1;ctx.setLineDash([4,3]);
        stroke([g.left,g.yy(leftPrice+leftBand),g.left+g.pw,g.yy(rightPrice+rightBand)]);
        stroke([g.left,g.yy(leftPrice-leftBand),g.left+g.pw,g.yy(rightPrice-rightBand)]);
        ctx.restore();
      }
      for(const rule of rules.filter(r=>r.mode==='fast'))shade(rule,3,'rgba(214,145,65,.13)','rgba(180,105,30,.8)');
      for(const rule of rules.filter(r=>r.mode==='near'))shade(rule,1,'rgba(83,105,134,.18)','rgba(83,105,134,.85)');
      const last=rightPrice,near=rules.find(r=>r.mode==='near'),fast=rules.find(r=>r.mode==='fast');
      ctx.font='11px monospace';ctx.textAlign='left';ctx.fillStyle='#536986';
      if(near){const band=Math.max(p.priceTick*2,Math.abs(last)*near.pct/100);ctx.fillText('接近 '+near.pct+'% · '+(last-band).toFixed(2)+' – '+(last+band).toFixed(2)+(band>Math.abs(last)*near.pct/100?'（最少两跳）':''),g.left+6,Math.max(g.top+12,g.yy(last+band)-4));}
      if(fast){const band=Math.max(p.priceTick*2,Math.abs(last)*fast.pct/100)*3;ctx.fillText('快速接近 '+(last-band).toFixed(2)+' – '+(last+band).toFixed(2)+'（需满足速度条件）',g.left+6,Math.max(g.top+24,g.yy(last+band)-4));}
    }
    if(!l.dynamic){ctx.strokeStyle=lineTriggered(p,l)?'#d3362d':'#536986';stroke(coords);}
    if(rules.length){ctx.fillStyle='#536986';ctx.fillText('提醒',coords[0]+6,coords[1]-3);}
  }
  if(p.tool==='trend'&&p.first&&p.cursor){
    const pt=pointAt(p,{offsetX:p.cursor.x,offsetY:p.cursor.y});
    if(pt){ctx.setLineDash([4,3]);stroke(linePixels({a:p.first,b:pt},g))}
  }
  for(const marker of p.config.trendMarkers||[]){
    if(marker.hidden)continue;
    const x=chartX(g,marker.timestamp);
    if(!Number.isFinite(x)||x<g.left||x>g.left+g.pw)continue;
    ctx.save();ctx.strokeStyle='#b9652f';ctx.fillStyle='#b9652f';ctx.lineWidth=1.5;ctx.setLineDash([5,4]);
    stroke([x,g.top,x,g.top+g.ph]);ctx.setLineDash([]);ctx.font='11px sans-serif';ctx.textAlign='left';
    ctx.fillText('播报 '+new Date(marker.timestamp*1000).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}),Math.min(x+4,g.left+g.pw-110),g.top+14);
    if(typeof marker.price==='number'&&Number.isFinite(marker.price)&&marker.price>0){
      const y=g.yy(marker.price),label='价格 '+String(marker.price);
      ctx.font='10px sans-serif';
      if(y>=g.top&&y<=g.top+g.ph){
        ctx.lineWidth=1.5;stroke([Math.max(g.left,x-7),y,Math.min(g.left+g.pw,x+7),y]);
        const width=ctx.measureText(label).width;
        ctx.fillText(label,Math.max(g.left,Math.min(x+9,g.left+g.pw-width)),Math.max(g.top+11,Math.min(y-4,g.top+g.ph-2)));
      }else ctx.fillText(label+'（范围外）',Math.max(g.left,Math.min(x+4,g.left+g.pw-110)),g.top+27);
    }else{ctx.font='10px sans-serif';ctx.fillText('价格未记录',Math.max(g.left,Math.min(x+4,g.left+g.pw-70)),g.top+27)}
    ctx.restore();
  }
  ctx.restore();
}
function pointAt(p,e){
  const g=p.geometry;if(!g||!p.bars.length)return;
  const point=Number.isFinite(e.clientX)?canvasPointer(p.canvas,e):{x:e.offsetX,y:e.offsetY};
  const i=g.timeX?Math.max(0,g.view.findLastIndex(bar=>g.timeX(bar.ts)<=point.x)):clamp(Math.floor((point.x-g.left)/(g.pw*(g.fraction??1))*g.view.length),0,g.view.length-1);
  return {ts:g.view[i].ts,price:Number((g.hi-(point.y-g.top)/g.ph*(g.hi-g.lo)).toFixed(6))};
}
function pixelHit(l,g,x,y){
  const [ax,ay,bx,by]=linePixels(l,g),dx=bx-ax,dy=by-ay;
  const u=clamp(((x-ax)*dx+(y-ay)*dy)/(dx*dx+dy*dy||1),0,1);
  return Math.hypot(x-ax-u*dx,y-ay-u*dy)<7;
}
function hitsAt(p,y,x){
  const pt=pointAt(p,{offsetX:x,offsetY:y});if(!pt)return [];
  return [...p.config.lines.filter(l=>!l.hidden&&l.symbol===p.symbol&&pixelHit(l,p.geometry,x,y)),
    ...(p.dynamicHits||[]).filter(l=>Math.abs(l.y-y)<7).map(l=>({...l,dynamic:true,symbol:p.symbol,a:{ts:pt.ts,price:l.price}}))];
}
function startTool(p,tool,first){
  if(tool==='trend'&&p.bars.length){
    if(p.fit){p.count=p.bars.length;p.fit=false}
    freezeY(p);
  }
  menu.close();p.tool=tool;p.first=first;mark(p);
  p.badge.textContent+=' · '+(first?'点终点':'点图定位')+' · Esc 取消';
}
function finishTool(p,pt){
  if(p.tool==='trend'&&!p.first){startTool(p,'trend',pt);return}
  if(p.first?.ts===pt.ts)return;
  const l={id:crypto.randomUUID(),symbol:p.symbol,a:p.first||pt,b:p.first?pt:null};
  const alarm=p.tool==='alarm';p.tool=null;p.first=null;p.justDrew=true;mark(p);
  p.config.lines.push(l);savePage();p.schedule();if(alarm)alertForm(p,l);document.dispatchEvent(new Event("sr-drawn"));
}
function contextActions(p,pt,y){
  const hits=hitsAt(p,y,p.cursor?.x||0);
  if(hits.length){lineMenu(p,hits);return}
  openMenu(p.symbol+' · '+pt.price);
  button(section(),'在此价位提醒',()=>{p.tool='alarm';finishTool(p,pt)});
  button(menu,'水平线',()=>{menu.close();p.tool='horizontal';finishTool(p,pt)});
  button(menu,'从这里画两点线',()=>startTool(p,'trend',pt));done();
}
function ruleId(p,l){return l.dynamic?page.id+'|'+panels.indexOf(p)+'|'+p.symbol+'|'+l.id:l.id}
async function requestRules(method,data){
  const res=await fetch('/api/reminders',method?{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(data)}:{});
  const result=await res.json();if(!res.ok)throw Error(result.error);
  ruleList=result.rules;notifications=result.events;
  const keys=new Set(notifications.map(event=>event.id+'|'+event.stamp));
  if(observedEvents!==null){
    for(const event of notifications){
      const eventKey=event.id+'|'+event.stamp;
      if(!observedEvents.has(eventKey))triggeredLines.set(event.page+'|'+event.panel+'|'+eventLineId(event),eventKey);
    }
  }
  observedEvents=keys;
  for(const panel of panels)if(!panel.el.hidden)panel.schedule();
  document.querySelector('#control-panel').title=result.error?'提醒服务异常':'图表、页面与提醒';
}
function lineMenu(p,hits){
  openMenu('线位');for(const l of hits){
    const row=section((l.dynamic?supportPeriodLabels[l.source]+' Dynamic':l.b?'两点线':'水平线')+' · '+l.a.price);
    button(row,'设提醒',()=>alertForm(p,l));
    const id=ruleId(p,l);
    if(ruleList.some(r=>r.id===id))button(row,'关闭提醒',async()=>{await requestRules('DELETE',{id});lineMenu(p,hits)});
    button(row,l.dynamic?'忽略此区域':'删除线',async()=>{
      await requestRules('DELETE',{id});
      if(l.dynamic)p.config.ignored.push(p.symbol+'|'+l.id);
      else p.config.lines=p.config.lines.filter(x=>x.id!==l.id);
      savePage();p.schedule();openMenu('已移除');
      button(menu,'撤销移除线位',()=>{if(l.dynamic)p.config.ignored=p.config.ignored.filter(k=>k!==p.symbol+'|'+l.id);else p.config.lines.push(l);savePage();p.schedule();menu.close()});done();
    });
  }done();
}
function closeChoice(parent,p,line){
  const label=element(parent,'label'),input=element(label,'input');
  input.type='checkbox';input.disabled=Number(p.el.querySelector('.period').value)===0;
  input.checked=!input.disabled&&linkedRules(p,line).some(r=>r.closePeriod);
  label.append(' 仅在本周期收盘时确认');return input;
}
function alertForm(p,l){
  if(p.replay){openMenu('请退出历史回放后设置实时提醒');done();return}
  openMenu(p.symbol+' · '+(l.dynamic?supportPeriodLabels[l.source]+' Dynamic ':'')+l.a.price);
  p.highlight=l.id;p.schedule();
  menu.addEventListener('close',()=>{p.highlight=null;p.schedule()},{once:true});
  if(DerivedSeries.parse(p.symbol)){
    section('组合数值触及或穿过线位时提醒。');
    const confirm=closeChoice(menu,p,l);
    const id=ruleId(p,l);
    button(section(),'设置触碰提醒',async()=>{
      for(const old of linkedRules(p,l))await requestRules('DELETE',{id:old.id});
      await requestRules('POST',{id:id+'|touch',symbol:p.symbol,page:page.id,panel:panels.indexOf(p),a:l.a,b:l.b,mode:'touch',closePeriod:confirm.checked?Number(p.el.querySelector('.period').value):0,pct:0});
      menu.close();p.schedule();
    });
    done();return;
  }
  section('距离阈值（价格百分比，至少两个最小变动价位）');
  section('快速接近：5 秒内靠近至少一个阈值，且剩余距离在三个阈值内。');
  if(l.dynamic)section('跟随此 Dynamic 区域更新，区域消失时暂停。');
  for(const [mode,label] of [['near','接近提醒'],['fast','快速接近提醒']]){
    const row=section(),input=element(row,'input');
    input.type='number';input.min='.001';input.max='10';input.step='any';
    input.value=linkedRules(p,l).find(rule=>rule.mode===mode)?.pct??.15;
    row.append(document.createTextNode('% '));
    button(row,label,async()=>{
      if(!input.reportValidity())return;
      const id=ruleId(p,l);
      for(const old of linkedRules(p,l))if(old.id===id&&old.mode===mode)await requestRules('DELETE',{id:old.id});
      await requestRules('POST',{id:id+'|'+mode,symbol:p.symbol,page:page.id,panel:panels.indexOf(p),a:l.a,b:l.b,mode,pct:Number(input.value),source:l.source,anchor:l.anchor});
      menu.close();p.schedule();
    });
  }
  done();
}
function jump(item){
  const target=model.pages.find(x=>x.id===item.page);if(!target)return;
  menu.close();switchPage(target);const p=panels[item.panel];if(p)p.el.scrollIntoView({block:'nearest'});
}
async function center(){
  await requestRules();openMenu('提醒中心');
  for(const r of ruleList){const row=section(r.symbol+' · '+(r.mode==='touch'?'触碰':r.mode==='near'?'接近':'快速接近')+' · '+r.a.price+(r.mode==='touch'?'':' · '+r.pct+'%'));
    button(row,'定位',()=>jump(r));button(row,'关闭',async()=>{await requestRules('DELETE',{id:r.id});center()})}
  if(!ruleList.length)section('暂无监控线位');
  for(const e of notifications.slice(0,30))button(section(),new Date(e.stamp*1000).toLocaleTimeString()+' '+e.symbol+' '+e.price+' → '+e.target.toFixed(3),()=>jump(e));
  done();
}
const pageDeleteUndo=[],pageDeleteRedo=[];
let pageDeletionQueue=Promise.resolve();
function queuePageDeletion(operation){
  const job=pageDeletionQueue.then(operation);
  pageDeletionQueue=job.catch(()=>{});
  return job;
}
async function deletePageEntries(ids){
  const selected=new Set(ids);
  if(pinnedPageId)selected.delete(pinnedPageId);
  const owners=model.pages.filter(item=>selected.has(item.id));
  if(!owners.length)return;
  savePage();
  await requestRules();
  const reminders=ruleList.filter(rule=>selected.has(rule.page));
  const removed=[];
  let history;
  try{
    for(const rule of reminders){
      await requestRules('DELETE',{id:rule.id});removed.push(rule);
    }
    history=await removePageHistory(owners);
  }catch(error){
    await Promise.allSettled(removed.map(rule=>requestRules('POST',rule)));
    throw error;
  }
  const entries=owners.map(item=>({item,index:model.pages.indexOf(item),group:pageGroup(item)}));
  const active=selected.has(page?.id)?page.id:null;
  const index=active?model.pages.indexOf(page):0;
  model.pages=model.pages.filter(item=>!selected.has(item.id));
  if(active)switchPage(model.pages[Math.min(index,model.pages.length-1)]);
  else savePageTabs();
  return {entries,active,reminders,history};
}
async function deletePageWithUndo(ids){
  const record=await deletePageEntries(ids);
  if(record){pageDeleteUndo.push(record);pageDeleteRedo.length=0}
}
async function undoPageDeletion(){
  const record=pageDeleteUndo.at(-1);
  if(!record)return;
  const restored=[];
  try{
    for(const rule of record.reminders){
      await requestRules('POST',rule);restored.push(rule);
    }
    if(record.history.length){
      const db=await pageHistoryDb();
      await pageHistoryTransaction(db,'readwrite',store=>{
        for(const [key,value] of record.history)store.put(value,key);
      });
    }
  }catch(error){
    await Promise.allSettled(restored.map(rule=>requestRules('DELETE',{id:rule.id})));
    throw error;
  }
  for(const {item,index,group} of record.entries){
    if(group&&!pageGroup(item))(model.pageGroups??=[]).push(group);
    deletingPageHistory.delete(item);
    model.pages.splice(index,0,item);
  }
  const active=record.entries.find(({item})=>item.id===record.active)?.item;
  savePageTabs();
  if(active||!page)switchPage(active||record.entries[0].item);
  pageDeleteUndo.pop();
  pageDeleteRedo.push(record.entries.map(({item})=>item.id));
}
async function redoPageDeletion(){
  const ids=pageDeleteRedo.at(-1);
  if(!ids)return;
  const record=await deletePageEntries(ids);
  if(record)pageDeleteUndo.push(record);
  pageDeleteRedo.pop();
}
document.addEventListener('keydown',event=>{
  if(archiveViewer||event.defaultPrevented||event.isComposing||event.repeat||event.altKey||
      !(event.ctrlKey||event.metaKey)||event.code!=='KeyZ'||menu.open||
      event.target.closest?.('input,textarea,select,[contenteditable]:not([contenteditable="false"])'))return;
  event.preventDefault();
  queuePageDeletion(event.shiftKey?redoPageDeletion:undoPageDeletion).catch(error=>{
    openMenu(event.shiftKey?'重做删除未完成':'撤销删除未完成');section(error.message);done();
  });
});
async function deletePage(){
  if(isPinnedPage(page))return;
  const owner=page;
  await requestRules();const own=ruleList.filter(r=>r.page===owner.id);
  openMenu('删除 '+owner.name+'，同时移除 '+own.length+' 条提醒？');
  const confirmDelete=button(menu,'删除本页',async()=>{
    confirmDelete.disabled=true;
    try{
      await queuePageDeletion(()=>deletePageWithUndo([owner.id]));
      menu.close();
    }catch(error){openMenu('删除未完成');section(error.message);done()}
  });done();
}
function addWorkspacePage(){
  const next=newConfig('页面 '+(model.pages.length+1));
  model.pages.push(next);switchPage(next);contractDesk(panels[0],false,true);
}
document.querySelector('#newpage').onclick=addWorkspacePage;
document.addEventListener('keydown',e=>{if(e.key==='Escape')for(const p of panels){p.tool=null;p.first=null;mark(p);p.schedule()}});
window.addEventListener('pagehide',savePage);
workspace.addEventListener('pointerup',()=>setTimeout(savePage,0));
let wheelTimer;workspace.addEventListener('wheel',()=>{clearTimeout(wheelTimer);wheelTimer=setTimeout(savePage,300)});
switchPage(model.pages.find(x=>x.id===model.current)||model.pages[0],false);
let alertAudio=null;
function unlockAlertAudio(){
  try{
    const AudioContextClass=window.AudioContext||window.webkitAudioContext;
    if(!AudioContextClass)return;
    alertAudio ||= new AudioContextClass();
    if(alertAudio.state==='suspended')alertAudio.resume().catch(()=>{});
  }catch{}
}
document.addEventListener('pointerdown',unlockAlertAudio,{once:true});
document.addEventListener('keydown',unlockAlertAudio,{once:true});
function playAlertSound(){
  if(model.alertSound===false)return;
  unlockAlertAudio();
  if(!alertAudio||alertAudio.state!=='running')return;
  const now=alertAudio.currentTime;
  for(const [offset,frequency] of [[0,523.25],[0.11,659.25],[0.22,783.99]]){
    const tone=alertAudio.createOscillator(),gain=alertAudio.createGain();
    tone.type='triangle';tone.frequency.value=frequency;
    gain.gain.setValueAtTime(0.001,now+offset);
    gain.gain.exponentialRampToValueAtTime(0.18,now+offset+0.02);
    gain.gain.exponentialRampToValueAtTime(0.001,now+offset+0.32);
    tone.connect(gain);gain.connect(alertAudio.destination);
    tone.start(now+offset);tone.stop(now+offset+0.34);
  }
}
let lastEvent=null;
async function pollAlerts(){
  try{
    await requestRules();
    const e=notifications[0],key=e&&e.id+e.stamp;
    if(lastEvent!==null&&key&&key!==lastEvent){
      if(!new URLSearchParams(location.search).has('lg')){
        playAlertSound();
        const msg=document.createElement('button');msg.className='event-toast';msg.textContent=e.symbol+' · '+(e.mode==='touch'?'触碰':e.mode==='near'?'接近':'快速接近')+' '+e.target.toFixed(3);msg.onclick=()=>{jump(e);msg.remove()};document.body.append(msg);setTimeout(()=>msg.remove(),12000);
      }
    }
    lastEvent=key||'';
  }catch{document.querySelector('#control-panel').title='提醒服务离线'}
  setTimeout(pollAlerts,1500);
}
if(!archiveViewer)pollAlerts();

async function deploy(){
  const owner=page,symbol=panels[0].symbol;
  openMenu('部署附图 · '+symbol);
  const status=section('正在读取可选合约…');
  const res=await(await fetch('/api/contracts?q='+encodeURIComponent(symbol))).json();
  if(page!==owner||!status.isConnected)return;
  status.textContent='逐行选择，完成后一起应用';
  const options=res.contracts?.filter(x=>x.underlying?.toLowerCase()===symbol.toLowerCase())||[];
  const edits=[];
  panels.slice(1).filter(p=>!p.el.hidden).forEach((p,i)=>{
    const row=section('附图 '+(i+1));
    const choice=document.createElement('select'), period=p.el.querySelector('.period').cloneNode(true);
    for(const s of new Set(['',symbol,p.symbol,...options.map(x=>x.symbol)]))choice.add(new Option(s||'空',s));
    choice.value=p.symbol;period.value=periodOf(p);row.append(choice,period);edits.push({p,choice,period});
  });
  button(section(),'应用',()=>{
    for(const {p,choice,period} of edits){
      if(choice.value===p.symbol&&period.value===periodOf(p))continue;
      replayExit(p,{refreshLive:false});p.request++;p.symbol=choice.value;p.bars=[];p.allBars=[];p.overlayData={};p.overlayEpoch=(p.overlayEpoch||0)+1;
      p.yBounds=null;p.fit=true;p.offset=0;p.el.querySelector('.period').value=period.value;onContract(p);refresh(p);p.schedule();
    }
    savePage();menu.close();
  });done();
}

// Floating inspector and chart-local line palette.
function element(parent,tag,text,cls){
  const node=document.createElement(tag);if(text!==undefined)node.textContent=text;
  if(cls)node.className=cls;parent.append(node);return node;
}
function floating(title,cls){
  const box=element(document.body,'aside',undefined,'sr-float '+cls);
  box.hidden=true;
  const grip=element(box,'header');element(grip,'strong',title);
  button(grip,'×',()=>{box.hidden=true;box.dispatchEvent(new Event('dismiss'))}).setAttribute('aria-label','关闭');
  grip.onpointerdown=e=>{
    if(e.target.closest('button'))return;
    const r=box.getBoundingClientRect(),dx=e.clientX-r.left,dy=e.clientY-r.top;
    grip.setPointerCapture(e.pointerId);
    grip.onpointermove=v=>positionBox(box,v.clientX-dx,v.clientY-dy);
    grip.onpointerup=grip.onpointercancel=()=>{grip.onpointermove=null};
  };return box;
}
function positionBox(box,x,y){
  const rect=box.getBoundingClientRect(),scaleX=rect.width/(box.offsetWidth||1)||1,scaleY=rect.height/(box.offsetHeight||1)||1;
  box.style.left=clamp(x/scaleX,0,Math.max(0,innerWidth/scaleX-box.offsetWidth))+'px';
  box.style.top=clamp(y/scaleY,0,Math.max(0,innerHeight/scaleY-box.offsetHeight))+'px';box.style.right='auto';box.style.bottom='auto';
}
const inspector=floating('Structure Reminder','sr-inspector'),palette=floating('图上线位','sr-palette');
let mode='页面',slot=0,paletteOwner=null,allAlerts=false;
const selectedSlots=new Set([0]);
const modes=element(inspector,'nav'),pageBar=element(inspector,'div',undefined,'sr-bar'),bodyPane=element(inspector,'article');
function select(parent,choices,current,change){
  const node=element(parent,'select');
  choices.forEach(([key,label])=>node.add(new Option(label,key)));node.value=current;
  node.onchange=()=>change(node.value);return node;
}
function visiblePanels(){return panels.filter(p=>!p.el.hidden)}
function setPeriod(p,v){
  const control=p.el.querySelector('.period');if(control.value===v)return;
  control.value=v;control.onchange();mark(p);
}
function dateRangeLabel(dates){return dates.from+' 至 '+dates.to}
function updateDateChoice(chart){
  const control=chart.el.querySelector('.days'),dates=chart.config?.otmDates;
  const option=control.querySelector('option[value="otm-dates"]');
  if(!dates){
    option?.remove();
    if(!control.value)control.value=page.days||'365';
    return;
  }
  const choice=option||new Option('','otm-dates');
  choice.textContent=dateRangeLabel(dates);
  if(!option)control.add(choice);
  control.value=choice.value;
}
function applyPageDays(chart,days,replaceDates=false){
  if(replaceDates&&chart.config.otmDates){
    delete chart.config.otmDates;updateDateChoice(chart);
    chart.allBars=[];chart.bars=[];
  }
  if(chart.config.otmDates)return;
  const control=chart.el.querySelector('.days');
  if(![...control.options].some(o=>o.value===days))control.add(new Option(days,days));
  control.value=days;chart.restoreRange=null;chart.fit=true;chart.offset=0;chart.yBounds=null;
  if(chart.replay)replayApply(chart);
  else if(chart.allBars?.length)chart.bars=applyHistoryRange(chart,chart.allBars);
  if(!chart.replay)refresh(chart);
  chart.schedule();
}
function assignSymbol(p,symbol,dates=p.symbol===symbol?p.config.otmDates:null){
  const sameDates=p.config.otmDates?.from===dates?.from&&p.config.otmDates?.to===dates?.to;
  if(p.symbol===symbol&&sameDates)return;
  if(dates)p.config.otmDates=dates;else delete p.config.otmDates;
  updateDateChoice(p);
  p.restoreRange=null;p.config.range=null;
  for(const input of p.el.querySelectorAll('.overlay-periods input'))input.checked=false;
  p.config.dynamicChosen=false;
  replayExit(p,{refreshLive:false});p.request++;p.symbol=symbol;p.bars=[];p.allBars=[];p.overlayData={};
  p.overlayEpoch=(p.overlayEpoch||0)+1;p.fit=true;p.yBounds=null;p.offset=0;p.dynamicList=[];p.priceTick=null;p.quote=null;p.dataNote='';p.loading=false;
  if(DerivedSeries.parse(symbol)){p.autoY=true;p.yScale=1;p.yShift=0;updateButtons(p)}
  onContract(p);refresh(p);p.schedule();
}
function linesOf(p){
  const time=p.bars.at(-1)?.ts||Date.now()/1000;
  return [...(p.dynamicList||[]),...p.config.lines.filter(l=>l.symbol===p.symbol)].sort((a,b)=>linePrice(b,time)-linePrice(a,time));
}
function lineName(p,l){
  const price=linePrice(l,p.bars.at(-1)?.ts||Date.now()/1000);
  return (l.dynamic?supportPeriodLabels[l.source]+' Dynamic':l.b?'两点线':'水平线')+'　'+Number(price.toFixed(5));
}
function chartLayer(chart){
  if(!chart.symbol)return null;
  return {
    symbol:chart.symbol,period:periodOf(chart),
    days:Number(chart.el.querySelector('.days').value)||Number(page.days)||3,
    dates:chart.config.otmDates
  };
}
function chartLayerCount(chart){
  return Number(!!chart.symbol)+(chart.config.mergeLayers?.length||0);
}
function mergeTree(charts){
  if(charts.length===1)return panels.indexOf(charts[0]);
  for(const [start,end,axis] of [['left','right','row'],['top','bottom','column']]){
    const ordered=charts.map(chart=>({chart,rect:chart.el.getBoundingClientRect()})).sort((a,b)=>a.rect[start]-b.rect[start]);
    let edge=ordered[0].rect[end];
    for(let i=1;i<ordered.length;i++){
      if(ordered[i].rect[start]>=edge-.5){
        return {axis,a:mergeTree(ordered.slice(0,i).map(item=>item.chart)),b:mergeTree(ordered.slice(i).map(item=>item.chart))};
      }
      edge=Math.max(edge,ordered[i].rect[end]);
    }
  }
  const mid=Math.ceil(charts.length/2);
  return {axis:'row',a:mergeTree(charts.slice(0,mid)),b:mergeTree(charts.slice(mid))};
}
function pruneMergeTree(tree,remove){
  if(typeof tree==='number')return remove.has(tree)?null:tree;
  const a=pruneMergeTree(tree.a,remove),b=pruneMergeTree(tree.b,remove);
  if(a===null||b===null)return a??b;
  return {...tree,a,b};
}
function appendMergeLayers(chart,layers){
  chart.config.mergeLayers=[...(chart.config.mergeLayers||[]),...layers];
  chart.mergeViewport=null;
  refreshMergeLayers(chart);
  chart.schedule();
}
function refreshMergeLayers(chart){
  const layers=chart.config.mergeLayers;
  if(!layers?.length||chart.mergeLoading===layers)return;
  chart.mergeLoading=layers;
  const data=new Map((chart.mergeData?[...chart.mergeData]:[]).filter(([layer])=>layers.includes(layer)));
  const alive=()=>!chart.dead&&!chart.el.hidden&&chart.config.mergeLayers===layers;
  function update(){
    if(!alive())return;
    const entries=layers.map(layer=>data.get(layer));
    const done=entries.filter(entry=>entry&&!entry.partial&&!entry.loadFailed).length;
    const failures=entries.filter(entry=>entry?.loadFailed).length;
    paintChartProgress(chart,'merge',done,layers.length,'叠加图层 '+done+'/'+layers.length+
      (failures?' · '+failures+' 层加载未完成':''));
    if(done+failures===layers.length){chart.mergeData=data;chart.schedule()}
  }
  update();
  Promise.all(layers.map(async layer=>{
    try{data.set(layer,await readSeries(layer.symbol,layer.period,layer.days,alive,layer.dates))}
    catch(error){
      const previous=data.get(layer);
      data.set(layer,{...previous,bars:previous?.bars||[],note:error.message,loadFailed:true});
    }
    update();
  })).finally(()=>{if(chart.mergeLoading===layers)chart.mergeLoading=null});
}
let mergePanelOpen=false;
function renderMergePanel(parent,destination,chosen){
  const owner=page,id=panels.indexOf(destination);
  const label=id?'附图 '+id:'主图';
  const area=element(parent,'section');
  element(area,'h4','Merge · 合并图层');
  const sources=chosen.filter(chart=>chart!==destination);
  const actions=element(area,'div',undefined,'sr-row');
  if(sources.length){
    const valid=chosen.every(chart=>chartLayerCount(chart)>0);
    element(actions,'span',valid?'合并到 '+label+'，收起其余所选图格。':'请先为所选的空白图格配置合约。');
    button(actions,'合并 '+chosen.length+' 图',()=>{
      if(owner!==page||!valid)return;
      savePage();
      if(syncView)syncToggle(syncView.owner);
      for(const chart of chosen)replayExit(chart,{refreshLive:false});
      const original=page.layout==='free'?page.tree:mergeTree(visiblePanels());
      const moving=sources.flatMap(chart=>[chartLayer(chart),...(chart.config.mergeLayers||[])].filter(Boolean));
      appendMergeLayers(destination,structuredClone(moving));
      const remove=new Set(sources.map(chart=>panels.indexOf(chart)));
      page.tree=original;rememberSplit();
      page.tree=pruneMergeTree(original,remove);
      layout('free');
      slot=id;selectedSlots.clear();selectedSlots.add(id);
      savePage();renderInspector();
    }).disabled=!valid;
  }else{
    element(actions,'span','添加图层到 '+label);
    for(const [kind,name] of [['kline','K线'],['spread','价差'],['otm','虚值']]){
      button(actions,name,()=>{
        const add=(symbol,dates)=>{
          if(owner!==page||destination.dead||destination.el.hidden)return;
          replayExit(destination,{refreshLive:false});
          appendMergeLayers(destination,[{symbol,dates,period:periodOf(destination),days:Number(page.days)||3}]);
          savePage();renderInspector();
        };
        if(kind==='kline')contractDesk(destination,false,false,add);
        else configureDerived(destination,'single',{kind,apply:add});
      });
    }
  }
  for(const layer of destination.config.mergeLayers||[]){
    const row=element(area,'div',undefined,'sr-row');
    element(row,'span',DerivedSeries.label(layer.symbol)+' · '+supportPeriodLabels[layer.period]+
      (layer.dates?' · '+dateRangeLabel(layer.dates):''));
    button(row,'移除图层',()=>{
      destination.config.mergeLayers=destination.config.mergeLayers.filter(item=>item!==layer);
      if(!destination.config.mergeLayers.length&&destination.mergeProgressNode)destination.mergeProgressNode.box.hidden=true;
      if(!destination.config.mergeLayers.length)destination.mergeY=null;
      if(!destination.config.mergeLayers.length){
        destination.mergeData=null;destination.mergeTimeline=null;
      }
      refreshMergeLayers(destination);
      savePage();destination.schedule();renderInspector();
    });
  }
}

const mergeColors=['#a27e39','#316da1','#b74a43','#39806a','#80619b','#a66a38','#4b7883','#965c77'];
const mergeTime=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});
function mergeWindow(chart,frame,span,start){
  const total=frame.last-frame.first;
  if(total<=0)return;
  const width=clamp(span,Math.min(total,frame.step*5),total);
  const from=clamp(start,frame.first,frame.last-width);
  chart.mergeViewport=width>=total?'all':{start:from,end:from+width};
  chart.schedule();
}
function zoomMerge(chart,factor,vertical,point){
  const frame=chart.mergeFrame;
  if(!frame)return;
  if(vertical){
    const {scale=1,offset=0}=chart.mergeY||{};
    const anchor=point?clamp((point.y-frame.top)/frame.height,0,1):.5;
    const next=clamp(scale*factor,.1,20);
    chart.mergeY={scale:next,offset:offset+(scale-next)*anchor};
    chart.schedule();
  }else{
    const anchor=point?clamp((point.x-frame.left)/frame.width,0,1):.5;
    const span=frame.end-frame.start;
    mergeWindow(chart,frame,span*factor,frame.start+(span-span*factor)*anchor);
  }
}
function resetMergeY(chart){
  chart.mergeY=null;
  chart.schedule();
}
function mergeWheel(chart,event){
  const frame=chart.mergeFrame;if(!frame)return;
  const width=frame.end-frame.start;
  const delta=Math.abs(event.deltaX)>Math.abs(event.deltaY)?event.deltaX:event.deltaY;
  const point=canvasPointer(chart.canvas,event);
  const onAxis=point.x<frame.left&&point.y>=frame.top&&point.y<=frame.top+frame.height;
  if(onAxis||event.ctrlKey||event.metaKey){
    zoomMerge(chart,Math.exp(clamp(delta,-100,100)*.003),onAxis||event.shiftKey,point);
  }else mergeWindow(chart,frame,width,frame.start+clamp(delta,-160,160)*width/500);
}
const mergeDetailTime=new Intl.DateTimeFormat('sv-SE',{
  timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',
  hour:'2-digit',minute:'2-digit',second:'2-digit'
});
function mergeLayerDetails(legend,axis){
  const match=axis.symbol.match(/^([A-Z]+)\.([A-Za-z]+)/);
  const name=match&&productNames[match[1]]?.[match[2].toLowerCase()];
  const title=[DerivedSeries.label(axis.symbol),name,supportPeriodLabels[axis.period]||axis.period].filter(Boolean).join(' · ');
  const item=element(legend,'div',undefined,'merge-layer-detail');
  const heading=element(item,'div');
  element(heading,'strong',title).style.color=axis.color;
  element(heading,'small',axis.bars?.length?'已加载 '+axis.bars.length.toLocaleString('en-US')+' 根':axis.note||'等待行情');
  heading.title=title+(axis.note?' · '+axis.note:'');
  return element(item,'div',undefined,'merge-layer-values');
}
function mergeBarDetails(axis,bar){
  if(!bar)return '无行情';
  if(DerivedSeries.parse(axis.symbol)||Number(axis.period)===0){
    return '值 '+bar.close+(bar.volume!=null?'  量 '+bar.volume:'');
  }
  return '开 '+bar.open+'  高 '+bar.high+'  低 '+bar.low+'  收 '+bar.close+(bar.volume!=null?'  量 '+bar.volume:'');
}
function drawMergedChart(chart,ctx,w,h,legend){
  if(chart.config.mergeLayers.some(layer=>!chart.mergeData?.has(layer))||
      (chart.symbol&&!chart.bars.length&&chart.loading))return;
  const layers=(chart.symbol?[{...chartLayer(chart),bars:chart.bars,note:chart.dataNote,primary:true}]:[]).concat(
    chart.config.mergeLayers.map(layer=>({...layer,...chart.mergeData?.get(layer)})));
  const axes=layers.map((layer,i)=>({...layer,index:i,color:mergeColors[i]||'hsl('+(i*137.508%360)+' 53% 39%)'}));
  chart.mergeFrame=null;chart.geometry=null;
  const loaded=axes.filter(axis=>axis.bars?.length);
  for(const axis of axes)axis.details=mergeLayerDetails(legend,axis);
  const heading=chart.chartHeading.querySelector('.sr-merge-heading');
  if(!loaded.length){heading.textContent='Merge';return}
  // Index the union of observed timestamps so closed sessions take no horizontal space.
  const timeline=chart.mergeTimeline;
  if(!timeline||timeline.series.length!==loaded.length||loaded.some((axis,i)=>axis.bars!==timeline.series[i])){
    const times=[...new Set(loaded.flatMap(axis=>axis.bars.map(bar=>bar.ts)))].sort((a,b)=>a-b);
    chart.mergeTimeline={series:loaded.map(axis=>axis.bars),times,positions:new Map(times.map((ts,i)=>[ts,i]))};
  }
  const {times,positions}=chart.mergeTimeline;
  const first=-.5,last=times.length-.5,step=1;
  const axisWidth=Math.max(5,Math.min(37,Math.floor(w*.26/axes.length)));
  const left=4+axisWidth*axes.length,right=w-8,top=legend.offsetTop+legend.offsetHeight+8,bottom=h-25;
  const width=right-left,height=bottom-top;
  if(width<15||height<15)return;
  const view=chart.mergeViewport;
  const recent=Math.max(first,last-clamp(Math.floor(width/6),30,180));
  const start=view==='all'?first:view?clamp(view.start,first,last-step):recent;
  const end=view&&view!=='all'?clamp(view.end,start+step,last):last;
  const x=ts=>left+(positions.get(ts)-start)/(end-start)*width;
  const timeAt=index=>times[clamp(Math.round(index),0,times.length-1)];
  chart.mergeFrame={first,last,step,start,end,left,width,top,height};
  const cursor=chart.mergeCursor,hover=cursor&&cursor.x>=left&&cursor.x<=right&&cursor.y>=top&&cursor.y<=bottom;
  const cursorTime=hover?timeAt(start+(cursor.x-left)/width*(end-start)):null;
  const {scale=1,offset=0}=chart.mergeY||{};
  const cursorX=hover?clamp(x(cursorTime),left,right):null;
  const markers=[];
  const detailTime=cursorTime??times.at(-1);
  heading.textContent=mergeDetailTime.format(detailTime*1000).replaceAll('-','/');
  for(const axis of axes){
    const bar=axis.bars?.findLast(item=>item.ts===detailTime);
    axis.details.textContent=axis.details.title=mergeBarDetails(axis,bar);
    axis.hoverBar=hover?bar:null;
  }
  ctx.font='10px monospace';ctx.lineWidth=1;
  const timeMarks=Math.min(4,Math.floor(width/85),Math.max(0,Math.floor(end-start)-1));
  for(let i=0;i<=timeMarks;i++){
    const fraction=timeMarks?i/timeMarks:.5;
    const pos=left+width*fraction;
    ctx.strokeStyle='#e7decd';ctx.beginPath();ctx.moveTo(pos,top);ctx.lineTo(pos,bottom);ctx.stroke();
    ctx.fillStyle='#897659';ctx.textAlign='center';
    const textX=clamp(pos,left+33,right-33);
    if(!hover||Math.abs(textX-clamp(cursorX,left+34,right-34))>69){
      ctx.fillText(mergeTime.format(timeAt(start+(end-start)*fraction)*1000),textX,h-8);
    }
  }
  for(const axis of [...axes].reverse()){
    const axisX=left-axis.index*axisWidth;
    ctx.lineWidth=1;ctx.strokeStyle=ctx.fillStyle=axis.color;ctx.textAlign='right';
    ctx.beginPath();ctx.moveTo(axisX,top);ctx.lineTo(axisX,bottom);ctx.stroke();
    const bars=axis.bars?.filter(bar=>positions.get(bar.ts)>=start&&positions.get(bar.ts)<=end)||[];
    if(!bars.length)continue;
    let lo=Infinity,hi=-Infinity;
    for(const bar of bars){lo=Math.min(lo,bar.low);hi=Math.max(hi,bar.high)}
    const pad=(hi-lo||Math.abs(hi)*.01||1)*.05;lo-=pad;hi+=pad;
    const range=hi-lo;
    hi-=offset*range;
    lo=hi-scale*range;
    const y=value=>top+(hi-value)/(hi-lo)*height;
    const price=axis.hoverBar?.close;
    const marker=Number.isFinite(price)?clamp(y(price),top+7,bottom-7):null;
    ctx.font='9px monospace';
    const ticks=height<130?2:4;
    for(let mark=0;mark<=ticks;mark++){
      const pos=top+mark*height/ticks;
      if(marker!=null&&Math.abs(marker-pos)<14)continue;
      ctx.fillText(Number((hi-(hi-lo)*mark/ticks).toPrecision(5)).toString(),axisX-3,pos+3,Math.max(1,axisWidth-5));
    }
    if(marker!=null)markers.push({axisX,color:axis.color,price,y:y(price),marker});
    ctx.save();ctx.beginPath();ctx.rect(left,top,width,height);ctx.clip();
    const definition=DerivedSeries.parse(axis.symbol);
    if(!definition&&Number(axis.period)>0){
      const spacing=width/(end-start);
      const candle=Math.min(5,spacing*.36);
      for(const bar of bars){
        const pos=x(bar.ts);
        ctx.strokeStyle=ctx.fillStyle=axis.color;
        ctx.beginPath();ctx.moveTo(pos,y(bar.high));ctx.lineTo(pos,y(bar.low));ctx.stroke();
        const open=y(bar.open),close=y(bar.close),body=Math.max(1,Math.abs(open-close));
        if(bar.close>=bar.open||spacing<4)ctx.fillRect(pos-candle,Math.min(open,close),Math.max(.5,candle*2),body);
        else ctx.strokeRect(pos-candle,Math.min(open,close),candle*2,body);
      }
    }else{
      const fields=definition?.overlay?[['P',optionOverlayColor('P')],['C',optionOverlayColor('C')],['close',axis.color]]:[['close',axis.color]];
      for(const [field,color] of fields){
        ctx.strokeStyle=ctx.fillStyle=color;ctx.lineWidth=1.4;ctx.beginPath();
        bars.forEach((bar,j)=>{if(j)ctx.lineTo(x(bar.ts),y(bar[field]));else ctx.moveTo(x(bar.ts),y(bar[field]))});
        if(bars.length===1)ctx.fillRect(x(bars[0].ts)-1,y(bars[0][field])-1,3,3);
        else ctx.stroke();
      }
    }
    if(axis.primary){
      const geometry={view:bars,left,top,ph:height,pw:width,lo,hi,yy:y,timeX:x};
      drawUserLines(chart,ctx,geometry);
    }
    ctx.restore();
  }
  if(hover){
    ctx.lineWidth=1;ctx.strokeStyle='#8c7957';ctx.setLineDash([4,4]);
    ctx.beginPath();ctx.moveTo(cursorX,top);ctx.lineTo(cursorX,bottom);ctx.stroke();
    for(const mark of markers){
      ctx.strokeStyle=ctx.fillStyle=mark.color;
      if(mark.y>=top&&mark.y<=bottom){
        ctx.globalAlpha=.55;ctx.beginPath();ctx.moveTo(left,mark.y);ctx.lineTo(cursorX,mark.y);ctx.stroke();ctx.globalAlpha=1;
        ctx.beginPath();ctx.arc(cursorX,mark.y,2.5,0,2*Math.PI);ctx.fill();
      }
      ctx.fillRect(mark.axisX-axisWidth+2,mark.marker-7,axisWidth-4,14);
      ctx.fillStyle='#fff';ctx.textAlign='right';
      const arrow=mark.y<top?'↑':mark.y>bottom?'↓':'';
      ctx.fillText(arrow+String(mark.price),mark.axisX-4,mark.marker+3,Math.max(1,axisWidth-6));
    }
    ctx.setLineDash([]);
    ctx.fillStyle='#6c5c40';ctx.textAlign='center';ctx.fillText(mergeTime.format(cursorTime*1000),clamp(cursorX,left+34,right-34),h-8);
  }
}

function mapPreview(parent){
  const map=element(parent,'div',undefined,'sr-map'),base=workspace.getBoundingClientRect();
  for(const p of visiblePanels()){
    const i=panels.indexOf(p),r=p.el.getBoundingClientRect();
    const cell=button(map,(i?'附 '+i:'主')+' · '+(DerivedSeries.label(p.symbol)||'待配置'),event=>{
      if(event.ctrlKey||event.metaKey){if(selectedSlots.has(i)&&selectedSlots.size>1)selectedSlots.delete(i);else selectedSlots.add(i);slot=selectedSlots.has(i)?i:[...selectedSlots].at(-1)}
      else{selectedSlots.clear();selectedSlots.add(i);slot=i}
      for(const chart of panels)chart.el.classList.remove('sr-locate');
      void p.el.offsetWidth;p.el.classList.add('sr-locate');renderInspector()});
    cell.onpointerdown=event=>{if(event.button===0&&event.ctrlKey){event.preventDefault();cell.onclick(event)}};
    cell.oncontextmenu=event=>{if(event.ctrlKey)event.preventDefault()};
    Object.assign(cell.style,{left:(r.left-base.left)/base.width*100+'%',top:(r.top-base.top)/base.height*100+'%',width:r.width/base.width*100+'%',height:r.height/base.height*100+'%'});
    cell.classList.toggle('active',selectedSlots.has(i));cell.setAttribute('aria-pressed',String(selectedSlots.has(i)));cell.classList.toggle('primary-selection',slot===i);
    const overlays=[...p.el.querySelectorAll('.overlay-periods input:checked')].map(x=>x.classList.contains('current-period')?supportPeriodLabels[periodOf(p)]:supportPeriodLabels[x.value]);
    element(cell,'small',mode==='画线'?(overlays.join('/')||'Dynamic 关')+' · 手画 '+p.config.lines.filter(l=>l.symbol===p.symbol).length:({kline:'K线',otm:'虚值',spread:'价差'}[chartMode(p)])+' · '+supportPeriodLabels[periodOf(p)]);
  }
}
function renderInspector(){
  if(inspector.hidden)return;
  modes.replaceChildren();pageBar.replaceChildren();bodyPane.replaceChildren();
  for(const name of ['页面','设置'])button(modes,name,()=>{mode=name;renderInspector()}).classList.toggle('active',mode===name);
  if(mode==='设置'){
    const sectionBox=element(bodyPane,'section');element(sectionBox,'h4','图表');
    const label=element(sectionBox,'label'),check=element(label,'input');
    check.type='checkbox';check.checked=model.crosshairSync!==false;
    label.append(document.createTextNode(' 同步其他图的十字线'));
    check.onchange=()=>{model.crosshairSync=check.checked;persist();panels.forEach(chart=>chart.schedule())};
    const alerts=element(bodyPane,'section');element(alerts,'h4','提醒');
    const soundLabel=element(alerts,'label'),sound=element(soundLabel,'input');
    sound.type='checkbox';sound.checked=model.alertSound!==false;
    soundLabel.append(document.createTextNode(' 提示音'));
    sound.onchange=()=>{model.alertSound=sound.checked;persist();preview.disabled=!sound.checked;if(sound.checked)playAlertSound()};
    const preview=button(alerts,'试听',playAlertSound);
    preview.disabled=model.alertSound===false;
    return;
  }
  if(page)select(pageBar,model.pages.map(x=>[x.id,x.name]),page.id,id=>switchPage(model.pages.find(x=>x.id===id)));
  button(pageBar,'＋ 新页',addWorkspacePage);
  button(pageBar,'保存 / 导入',archiveDesk);
  if(!page){element(bodyPane,'p','暂无页面，点击＋新建页面或导入存档');return}
  if(!panels[slot]||panels[slot].el.hidden)slot=panels.findIndex(chart=>!chart.el.hidden);
  for(const i of selectedSlots)if(!panels[i]||panels[i].el.hidden)selectedSlots.delete(i);
  if(!selectedSlots.size)selectedSlots.add(slot);
  const p=panels[slot],chosen=selectedCharts(),kinds=new Set(chosen.map(chartMode)),kind=chartMode(p);
  if(mode==='页面'){
    const state=element(bodyPane,'div',undefined,'sr-series-modes');element(state,'strong','状态');
    for(const [key,label] of [['kline','K线'],['otm','虚值'],['spread','价差'],['mix','Mix']]){
      const control=button(state,label,()=>changePageMode(key));control.classList.toggle('active',(page.mode||'kline')===key);
      control.disabled=!!page.multiProduct&&!['kline','mix'].includes(key);
    }
    const merge=button(state,'Merge',()=>{mergePanelOpen=!mergePanelOpen;renderInspector()});
    merge.classList.toggle('active',mergePanelOpen);merge.setAttribute('aria-expanded',String(mergePanelOpen));
    if(page.multiProduct)element(state,'small','多品种页面可用 Mix 逐图配置');
    const row=element(bodyPane,'div',undefined,'sr-row');element(row,'strong','页面布局');
    select(row,[...layoutSelect.options].map(x=>[x.value,x.text]),page.layout,v=>{layoutSelect.value=v;layoutSelect.onchange();renderInspector()});
    
    button(row,'存为模板',()=>{const name=prompt('布局名称',page.name);if(!name?.trim())return;
      (model.layouts??={})[name.trim()]={layout:page.layout,tree:structuredClone(page.tree)};persist();renderInspector()});
    if(Object.keys(model.layouts||{}).length)select(row,[['','套用模板'],...Object.keys(model.layouts).map(n=>[n,n])],'',n=>{
      if(!n)return;const t=model.layouts[n];page.tree=structuredClone(t.tree);layoutSelect.value=t.layout;layoutSelect.onchange();renderInspector();
    });
  }
  mapPreview(bodyPane);
  element(bodyPane,'small','Ctrl / ⌘ + 左键多选图表 · 已选 '+chosen.length+' 图');
  if(mode==='页面'&&mergePanelOpen)renderMergePanel(bodyPane,p,chosen);
  if(page.mode==='mix'){
    const types=element(bodyPane,'div',undefined,'sr-chart-modes');element(types,'strong','所选图类型');
    for(const [key,label] of [['kline','K线'],['otm','虚值'],['spread','价差']])button(types,label,()=>changeSelectedMode(key)).classList.toggle('active',kinds.size===1&&kind===key);
  }
  const detail=element(bodyPane,'section');element(detail,'h4',(slot?'附图 '+slot:'主图')+'　'+(DerivedSeries.label(p.symbol)||'待配置'));
  if(p.config.mergeLayers?.length&&!mergePanelOpen)button(detail,'管理叠加图层',()=>{mergePanelOpen=true;renderInspector()});
  if(mode==='页面'){
    
    if(kinds.size>1){
      element(detail,'p','所选图类型不同；可先统一类型，或单击一张图单独配置。');
    }else if(kind==='kline'){
      button(detail,'批量选择',()=>contractDesk(p,true));
      button(detail,'单独选择合约',()=>contractDesk(p));
    }else{
      element(detail,'p',kind==='otm'?'每张图可选择一份或两份期权；默认计算时间价值，可选择包含实值显示期权价格。':'每张图独立选择两份期货，计算第一份减第二份。');
      if(kind==='otm')button(detail,'批量配置',()=>openOtmBatch(p));
      if(kind==='spread'&&visiblePanels().filter(chart=>chartMode(chart)==='spread').length>1)
        button(detail,chosen.length>1?'配置所选 '+chosen.length+' 图':'批量配置',()=>configureDerived(p,'batch'));
      button(detail,'配置',()=>configureDerived(p,'single'));
      if(p.symbol)button(detail,'清空此图',()=>{chosen.forEach(chart=>assignSymbol(chart,''));savePage();renderInspector()});
    }
    const periodControl=select(detail,Object.entries(supportPeriodLabels),periodOf(p),v=>{chosen.forEach(chart=>setPeriod(chart,v));savePage();renderInspector()});periodControl.setAttribute('aria-label','所选图周期');
    const group=element(detail,'span');
    const historyChoices=[['0.041666666666666664','1 小时'],['0.125','3 小时'],['0.25','6 小时'],['0.5','12 小时'],['1','1 天'],['2','2 天'],['3','3 天'],['7','7 天'],['30','30 天'],['90','90 天'],['365','最大可用']];
    if(p.config.otmDates)historyChoices.unshift(['otm-dates',dateRangeLabel(p.config.otmDates)]);
    const history=select(group,historyChoices,p.config.otmDates?'otm-dates':page.days||panels[0].el.querySelector('.days').value,v=>{
      if(v==='otm-dates')return;
      page.days=v;panels.forEach(chart=>applyPageDays(chart,v,true));savePage();renderInspector();
    });
    history.setAttribute('aria-label','显示时间范围');
    button(group,'设为默认',()=>{model.defaultDays=page.days||'1';persist();renderInspector()});
    button(group,'全部周期随主图',()=>{panels.slice(1).forEach(chart=>setPeriod(chart,periodOf(panels[0])));savePage();renderInspector()});
    for(const [sel,label] of [['.fit','显示全部'],['.auto','自动纵轴'],['.follow','跟随最新']])button(detail,label,()=>{chosen.forEach(chart=>chart.el.querySelector(sel).click());savePage()});
    if(page.layout==='free'||page.layout==='1')splitControls(element(detail,'div',undefined,'sr-split-tools'),p);
  }
  if(kind!=='kline'||kinds.size>1){
    element(bodyPane,'small','历史曲线按所选周期收盘价计算，线位提醒使用组合的实时计算值。');
    const drawing=element(bodyPane,'section');element(drawing,'h4','画线');
    button(drawing,'管理图上线位',()=>showPalette(p,inspector.offsetLeft-260,inspector.offsetTop+40));
    const reminders=element(bodyPane,'section');element(reminders,'h4','提醒');
    renderAlarmPane(reminders,p);
    return;
  }
  {
    const drawing=element(bodyPane,'section');element(drawing,'h4','画线');
    const detail=drawing;
    const bulk=element(detail,'div',undefined,'sr-row');
    button(bulk,'批量设置周期',()=>dynamicBatch(p));
    button(bulk,'预览并应用到页面',()=>{
      savePage();
      const periods=dynamicPeriods(p);
      openMenu('预览并应用画线周期');
      section('当前图周期：'+([...periods].map(v=>supportPeriodLabels[v]||v).join(' / ')||'全部关闭'));
      const chosen=[];
      for(const target of model.pages){
        const row=section();
        const label=document.createElement('label'),check=document.createElement('input');
        check.type='checkbox';check.checked=target===page;label.append(check,document.createTextNode(' '+target.name+' · '+target.charts.length+' 张图'));row.append(label);
        chosen.push([target,check]);
      }
      button(menu,'应用到所选页面',()=>{
        for(const [target,check] of chosen){
          if(!check.checked)continue;
          for(const chart of target.charts){
            if(!chart)continue;
            chart.current=false;
            chart.overlays=[...periods];
            chart.dynamicChosen=true;
          }
        }
        persist();
        restoring=true;
        switchPage(page);
        menu.close();
      });
      button(menu,'取消',()=>menu.close());
    });
    button(bulk,'全部随主图（一次）',()=>applyPeriods(visiblePanels().filter(chart=>chart!==panels[0]),dynamicPeriods(panels[0])));
    element(detail,'small','Dynamic 周期');
    for(const input of p.el.querySelectorAll('.overlay-periods input')){
      button(detail,input.classList.contains('current-period')?'本图':supportPeriodLabels[input.value],()=>{p.config.dynamicChosen=true;input.checked=!input.checked;p.schedule();refreshOverlayPeriods(p);savePage();renderInspector()}).classList.toggle('active',input.checked);
    }
    button(detail,'全部不显示',()=>{for(const input of p.el.querySelectorAll('.overlay-periods input'))input.checked=false;p.dynamicList=[];p.schedule();savePage();renderInspector()});
    button(detail,'管理图上线位',()=>showPalette(p,inspector.offsetLeft-260,inspector.offsetTop+40));
  }
  const reminders=element(bodyPane,'section');element(reminders,'h4','提醒');
  renderAlarmPane(reminders,p);
}
const panelToggle=document.querySelector('#control-panel');
panelToggle.title='打开或关闭面板（M）';
panelToggle.onclick=()=>{inspector.hidden=!inspector.hidden;renderInspector()};
function panelShortcut(e){
  if(e.defaultPrevented||e.repeat||e.isComposing||e.ctrlKey||e.altKey||e.metaKey||e.key.toLowerCase()!=='m')return;
  if(menu.open||e.target?.isContentEditable||e.target?.closest?.('input,textarea,select'))return;
  e.preventDefault();panelToggle.click();
}
document.addEventListener('keydown',panelShortcut);
document.addEventListener('sr-page',()=>{slot=0;selectedSlots.clear();selectedSlots.add(0);palette.hidden=true;paletteOwner=null;renderInspector()});
layoutSelect.addEventListener('change',renderInspector);
function showPalette(p,x,y){
  paletteOwner=p;palette.hidden=false;palette.classList.remove('drawing');renderPalette();positionBox(palette,x,y);
}
function renderPalette(){
  const p=paletteOwner;if(!p||palette.hidden)return;
  palette.querySelector('article')?.remove();const box=element(palette,'article');
  palette.querySelector('strong').textContent=(p.symbol||'空图')+' · '+supportPeriodLabels[periodOf(p)];
  if(p.symbol)for(const [label,tool] of [['水平线','horizontal'],['两点线','trend']])button(box,label,()=>{startTool(p,tool);palette.classList.add('drawing')});
  if(page.layout==='free')splitControls(element(box,'div',undefined,'sr-split-tools'),p);
  if(!p.symbol)return;
  const list=element(box,'section');
  for(const marker of p.config.trendMarkers||[]){
    const row=element(list,'div',undefined,'sr-line');
    element(row,'span','播报 '+new Date(marker.timestamp*1000).toLocaleString('zh-CN'));
    button(row,'移除',()=>{p.config.trendMarkers=p.config.trendMarkers.filter(item=>item.id!==marker.id);(p.config.trendMarkerDismissed??=[]).push(marker.id);savePage();p.schedule();renderPalette()});
  }
  for(const l of linesOf(p)){
    const row=element(list,'div',undefined,'sr-line'),key=p.symbol+'|'+l.id;
    const hidden=l.dynamic?p.config.ignored.includes(key):l.hidden;
    row.style.setProperty('--ink',l.dynamic?(l.price>=p.allBars.at(-1)?.close?'#bb6256':'#358b6a'):'#536986');
    const toggle=button(row,lineName(p,l),()=>{if(l.dynamic)p.config.ignored=hidden?p.config.ignored.filter(k=>k!==key):[...p.config.ignored,key];else l.hidden=!hidden;savePage();p.schedule();renderPalette()});
    toggle.classList.toggle('muted',!!hidden);
    row.onpointerenter=()=>{p.highlight=l.id;p.schedule()};row.onpointerleave=()=>{p.highlight=null;p.schedule()};
    if(!l.dynamic)button(row,'×',async()=>{await removeLineRules(p,l);p.config.lines=p.config.lines.filter(a=>a.id!==l.id);p.highlight=null;savePage();p.schedule();renderPalette();renderInspector()});
  }
}
function endPaletteDraw(){palette.classList.remove('drawing');renderPalette();renderInspector()}
document.addEventListener('sr-drawn',endPaletteDraw);
document.addEventListener('keydown',e=>{if(e.key==='Escape')endPaletteDraw()});
palette.addEventListener('dismiss',()=>{if(paletteOwner){paletteOwner.highlight=null;paletteOwner.schedule()}});
palette.addEventListener('contextmenu',event=>{event.preventDefault();if(paletteOwner){paletteOwner.tool=null;paletteOwner.first=null;paletteOwner.highlight=null;paletteOwner.schedule()}palette.hidden=true;paletteOwner=null});
function linkedRules(p,l){const id=ruleId(p,l);return ruleList.filter(r=>r.id===id||r.id===id+'|near'||r.id===id+'|fast'||r.id===id+'|touch')}
async function removeLineRules(p,l){for(const r of linkedRules(p,l))await requestRules('DELETE',{id:r.id})}
function renderAlarmPane(detail,p){
  const wrap=element(detail,'div',undefined,'sr-row');
  button(wrap,allAlerts?'范围：全部页面':'范围：当前图',()=>{allAlerts=!allAlerts;renderInspector()});
  button(wrap,'提醒记录',center);
  const cancelPage=button(wrap,'取消当前页面全部提醒',async()=>{
    cancelPage.disabled=true;
    try{
      await requestRules();
      for(const rule of ruleList.filter(rule=>rule.page===page.id))await requestRules('DELETE',{id:rule.id});
      panels.forEach(chart=>chart.schedule());renderInspector();
    }catch(error){cancelPage.disabled=false;cancelPage.title=error.message}
  });
  const selected=allAlerts?ruleList:ruleList.filter(r=>r.page===page.id&&r.panel===slot);
  element(detail,'small',selected.length?'显示 '+selected.length+' 条提醒':'此范围暂无提醒');
  for(const r of selected){const row=element(detail,'div',undefined,'sr-line');const owner=model.pages.find(item=>item.id===r.page);element(row,'span',(allAlerts?(owner?.name||'未知页面')+' · 图 '+(r.panel+1)+' · ':'')+r.symbol+' · '+(r.mode==='touch'?'触碰':r.mode==='near'?'接近':'快速接近')+' · '+r.a.price+(r.mode==='touch'?'':' · '+r.pct+'%'));button(row,'关闭',async()=>{await requestRules('DELETE',{id:r.id});renderInspector()})}
  const form=element(detail,'section');element(form,'h4','为线位设置提醒');const ls=linesOf(p);
  if(!ls.length){element(form,'small','当前图暂无可选线位');return}
  const target=select(form,ls.map((l,i)=>[String(i),lineName(p,l)]),'0',load);
  const checks={},percentages={};let confirm;
  const derived=!!DerivedSeries.parse(p.symbol);
  if(derived){
    const label=element(form,'label');checks.touch=element(label,'input');checks.touch.type='checkbox';checks.touch.checked=true;label.append(' 触碰提醒');confirm=closeChoice(form,p,ls[0]);
  }else{
    for(const [key,name] of [['near','接近'],['fast','快速接近']]){
      const label=element(form,'label');checks[key]=element(label,'input');checks[key].type='checkbox';label.append(' '+name+' ');
      const field=percentages[key]=element(label,'input');field.type='number';field.step='any';field.min='.001';field.max='10';field.required=true;label.append('%');
    }
  }
  function load(){
    const line=ls[+target.value],rr=linkedRules(p,line);
    if(confirm)confirm.checked=!confirm.disabled&&rr.some(r=>r.closePeriod);
    for(const key in checks){
      checks[key].checked=rr.some(r=>r.mode===key) || (key==='touch' && rr.some(r=>r.mode==='near'||r.mode==='fast'));
      if(percentages[key])percentages[key].value=rr.find(r=>r.mode===key)?.pct??.15;
    }
    p.highlight=line.id;p.schedule();
  }
  function valid(){return Object.keys(checks).every(key=>!checks[key].checked||!percentages[key]||percentages[key].reportValidity())}
  async function applyLine(chart,line,merge=false){
    const id=ruleId(chart,line),existing=linkedRules(chart,line);
    if(DerivedSeries.parse(chart.symbol)){
      for(const rule of existing)await requestRules('DELETE',{id:rule.id});
      if(Object.values(checks).some(input=>input.checked))await requestRules('POST',{id:id+'|touch',page:page.id,panel:panels.indexOf(chart),symbol:chart.symbol,mode:'touch',closePeriod:confirm?.checked?Number(chart.el.querySelector('.period').value):0,pct:0,a:line.a,b:line.b});
      return;
    }
    if(!checks.near && !checks.fast)return;
    for(const rule of existing)if(rule.id===id||(!merge&&!checks[rule.mode]?.checked))await requestRules('DELETE',{id:rule.id});
    for(const key in checks)if(checks[key].checked)await requestRules('POST',{id:id+'|'+key,page:page.id,panel:panels.indexOf(chart),symbol:chart.symbol,mode:key,pct:+percentages[key].value,a:line.a,b:line.b,source:line.source,anchor:line.anchor});
  }
  load();button(form,'应用方案',async()=>{
    if(p.replay||!valid())return;
    await applyLine(p,ls[+target.value]);p.schedule();renderInspector();
  });
  async function applyVisiblePage(){
    const charts=visiblePanels();
    for(const chart of charts){
      if(chart.replay||!chart.geometry)continue;
      const visible=linesOf(chart).filter(line=>{
        if(line.dynamic)return chart.dynamicHits?.some(hit=>hit.id===line.id);
        if(line.hidden)return false;
        const coords=linePixels(line,chart.geometry),top=chart.geometry.top,bottom=top+chart.geometry.ph;
        return Math.min(coords[1],coords[3])<=bottom&&Math.max(coords[1],coords[3])>=top;
      });
      for(const line of visible)await applyLine(chart,line,true);
      chart.schedule();
    }
  }
  button(form,'当前页面可见线位一键设置',async()=>{
    if(!valid()||!Object.values(checks).some(input=>input.checked))return;
    await applyVisiblePage();renderInspector();
  });
  const allButton=button(form,'全部页面可见线位一键部署',async()=>{
    if(!valid()||!Object.values(checks).some(input=>input.checked))return;
    const original=page,targets=[...model.pages],failed=[];
    allButton.disabled=true;
    try{
      for(const targetPage of targets){
        if(page!==targetPage)switchPage(targetPage);
        const charts=visiblePanels().filter(chart=>chart.symbol);
        const deadline=Date.now()+30000;
        while(Date.now()<deadline){
          if(charts.every(chart=>chart.bars.length&&!chart.loading)){
            await Promise.all(charts.filter(chart=>chartMode(chart)==='kline').map(chart=>refreshOverlayPeriods(chart,true)));
            charts.forEach(chart=>chart.schedule());
            await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
            if(charts.every(chart=>chartMode(chart)!=='kline'||[...chart.el.querySelectorAll('.overlay-periods input[value]:checked')].every(input=>input.value===periodOf(chart)||chart.overlayData?.[input.value]?.bars?.length)))break;
          }
          await new Promise(resolve=>setTimeout(resolve,300));
        }
        if(charts.some(chart=>!chart.bars.length||chart.loading||(chartMode(chart)==='kline'&&[...chart.el.querySelectorAll('.overlay-periods input[value]:checked')].some(input=>input.value!==periodOf(chart)&&!chart.overlayData?.[input.value]?.bars?.length)))){failed.push(targetPage.name);continue}
        await applyVisiblePage();
      }
    }catch(error){failed.push('操作中断：'+error.message)}
    finally{
      if(page!==original)switchPage(original);
      allAlerts=true;await requestRules();renderInspector();
      if(failed.length)alert('以下页面未完成：'+failed.join('、'));
      else alert('部署完成，面板已显示全部页面的提醒。');
    }
  });
}

function dynamicPeriods(chart){
  return new Set([...chart.el.querySelectorAll('.overlay-periods input:checked')].map(input=>
    input.classList.contains('current-period')?periodOf(chart):input.value));
}
function applyPeriods(charts,periods){
  for(const chart of charts){
    for(const input of chart.el.querySelectorAll('.overlay-periods input'))
      input.checked=!input.classList.contains('current-period')&&periods.has(input.value);
    chart.schedule();refreshOverlayPeriods(chart);
  }
  savePage();renderInspector();
}
function dynamicBatch(source){
  openMenu('批量设置 Dynamic 周期');
  const targets=section('应用到'),charts=new Set(visiblePanels());
  for(const chart of visiblePanels()){
    const i=panels.indexOf(chart),label=element(targets,'label'),check=element(label,'input');
    check.type='checkbox';check.checked=true;label.append(i?'附 '+i:'主图');
    check.onchange=()=>check.checked?charts.add(chart):charts.delete(chart);
  }
  const periods=dynamicPeriods(source),row=section('显示周期');
  for(const [value,label] of Object.entries(supportPeriodLabels)){
    const b=button(row,label,()=>{if(periods.has(value))periods.delete(value);else periods.add(value);b.classList.toggle('active',periods.has(value))});
    b.classList.toggle('active',periods.has(value));
  }
  button(section(),'应用到所选图',()=>{applyPeriods(charts,periods);menu.close()});
  button(menu,'清除所选图 Dynamic',()=>{applyPeriods(charts,new Set());menu.close()});
  button(menu,'取消',()=>menu.close());
}
function rankByVolume(rows,quotes){
  return [...rows].sort((a,b)=>(quotes[b.symbol]?.volume??-1)-(quotes[a.symbol]?.volume??-1)||a.symbol.localeCompare(b.symbol));
}
function balancedOptions(calls,puts,count,quotes){
  const half=Math.floor(count/2),out=[];
  for(let i=0;i<half;i++){if(calls[i])out.push(calls[i]);if(puts[i])out.push(puts[i])}
  return out.concat(rankByVolume([...calls.slice(half),...puts.slice(half)],quotes)).slice(0,count);
}
const monthSnapshots = new Map();
const pendingQuotes = new Map();
function fetchMonthQuotes(params){
  const url = '/api/option-quotes?' + params;
  if(!pendingQuotes.has(url)){
    const request = fetch(url, {signal:AbortSignal.timeout(32000)})
      .then(response => response.json())
      .finally(() => pendingQuotes.delete(url));
    pendingQuotes.set(url, request);
  }
  return pendingQuotes.get(url);
}
function applyEqualCharts(symbols,dates){
  page.mode='kline';page.multiProduct=symbols.length>1;
  const count=symbols.length;
  if(count===2){
    page.tree={axis:'row',a:0,b:1};
    layout('free');
  }else if([1,4,6,8].includes(count))layout(String(count));
  else{
    function split(indices,depth=0){
      if(indices.length===1)return indices[0];
      const middle=Math.ceil(indices.length/2);
      return {axis:depth%2?'column':'row',a:split(indices.slice(0,middle),depth+1),b:split(indices.slice(middle),depth+1)};
    }
    page.tree=split(Array.from({length:count},(_,i)=>i));layout('free');
  }
  panels.forEach(setup);
  const charts=visiblePanels();
  charts.forEach((chart,i)=>assignSymbol(chart,symbols[i]||'',dates||null));
  savePage();renderInspector();
}
function contractDesk(target,batch=false,browse=false,addLayer){
  if(!addLayer&&!browse&&chartMode(target)!=='kline'){configureDerived(target);return}
  const choosingProduct=browse;
  openMenu(addLayer?'新增 K 线图层':batch?'批量选约':'选择合约');menu.classList.add('contract-desk');menu.addEventListener('close',()=>menu.classList.remove('contract-desk'),{once:true});
  const owner=page,searchRow=section(),input=element(searchRow,'input');
  const dateFields=configurationDates(section(),addLayer?null:target.config.otmDates);
  input.placeholder='品种或完整合约代码';input.value=(target.symbol||panels[0].symbol||'').match(/\.([A-Za-z]+)/)?.[1]||'';
  const status=element(menu,'small'),actions=section(),targets=section(),grid=element(menu,'div',undefined,'sr-contracts');
  let version=0,rows=[],month='',quotes={},ready=false,exact=null,pickedLayer='';
  const selectedContracts=new Set();
  const targetsForSelection=selectedCharts().filter(chart=>chartMode(chart)==='kline');
  const charts=visiblePanels().filter(chart=>chartMode(chart)==='kline'&&(!batch||targetsForSelection.length<2||targetsForSelection.includes(chart))).sort((a,b)=>{
    const x=a.el.getBoundingClientRect(),y=b.el.getBoundingClientRect();return x.top-y.top||x.left-y.left;
  }),draft=charts.map(p=>p.symbol);
  let cursor=Math.max(0,charts.indexOf(target));
  function stage(symbol){
    draft[cursor]=symbol;cursor=Math.min(cursor+1,draft.length-1);render();
  }
  function install(p,s){
    if(addLayer){pickedLayer=s;render();return false}
    const dates=dateFields.read(s);if(dates.error)return false;
    const charts=targetsForSelection.includes(p)?targetsForSelection:[p];
    charts.forEach(chart=>assignSymbol(chart,s,dates.range||null));savePage();renderInspector();return true;
  }
  function confirmProduct(symbol){
    const dates=dateFields.read(symbol);if(dates.error)return;
    selectPageProduct(symbol,dates.range||null);
  }
  function render(){
    actions.replaceChildren();grid.replaceChildren();targets.replaceChildren();
    dateFields.show(batch?[...draft,exact?.symbol||month]:addLayer?[pickedLayer||exact?.symbol||month]:[exact?.symbol||month||target.symbol,target.symbol]);
    if(addLayer){
      if(pickedLayer)element(actions,'strong','已选 '+pickedLayer);
      button(actions,'确定添加',()=>{
        const dates=dateFields.read(pickedLayer);
        if(owner!==page||!pickedLayer||dates.error)return;
        addLayer(pickedLayer,dates.range);menu.close();
      }).disabled=!pickedLayer;
    }
    if(browse && !rows.length){ renderCategories(); return; }
    if(batch){
      element(actions,'strong','快速部署');
      const head=element(targets,'div',undefined,'sr-preview-head');element(head,'strong','布局预览');
      button(head,'清空当前格',()=>{draft[cursor]='';render()});
      const map=element(targets,'div',undefined,'sr-map'),base=workspace.getBoundingClientRect();
      for(const [i,symbol] of draft.entries()){
        const index=panels.indexOf(charts[i]),r=charts[i].el.getBoundingClientRect();
        const cell=button(map,(index?'附 '+index:'主图')+' · '+(symbol?.split('.')[1]||'空'),()=>{cursor=i;render()});
        cell.title=symbol||'空';cell.classList.toggle('active',i===cursor);
        Object.assign(cell.style,{left:(r.left-base.left)/base.width*100+'%',top:(r.top-base.top)/base.height*100+'%',width:r.width/base.width*100+'%',height:r.height/base.height*100+'%'});
      }
    }
    if(exact){
      const match=element(targets,'div');element(match,'strong','精确搜索结果');
      const label=exact.name+(exact.expired?' · 已到期':'');
      button(match,label,()=>{
        if(owner!==page)return;
        if(choosingProduct){confirmProduct(exact.symbol);return}
        if(batch){stage(exact.symbol);return}
        if(install(target,exact.symbol))menu.close();
      });
    }
    const futures=rankByVolume(rows.filter(r=>r.kind==='future'),quotes);
    const historicalMonth=exact?.expired&&exact.kind==='future'&&exact.symbol===month;
    const options=rows.filter(r=>r.underlying===month&&(r.expired||quotes[r.symbol]?.volume>0));
    const calls=rankByVolume(options.filter(r=>r.option_type==='C'),quotes),puts=rankByVolume(options.filter(r=>r.option_type==='P'),quotes);
    if(!addLayer&&!batch&&rows.length&&page.mode!=='mix'){
      const bar=element(actions,'div',undefined,'sr-quick-layout');
      element(bar,'strong','布局');
      const choices=[['','选择布局'],['equal:2','两图 · 等大'],...Array.from(layoutSelect.options).filter(o=>o.value!=='free').map(o=>['layout:'+o.value,o.text]),...Object.keys(model.layouts||{}).map(name=>['template:'+name,'模板 · '+name])];
      select(bar,choices,'',value=>{
        if(!value)return;
        if(value==='equal:2'){
          page.tree={axis:'row',a:0,b:1};layout('free');
        }else if(value.startsWith('template:')){
          const template=model.layouts[value.slice(9)];
          page.tree=structuredClone(template.tree);layout(template.layout);
        }else layout(value.slice(7));
        panels.forEach(setup);savePage();renderInspector();render();
      });
      const current=visiblePanels();
      const count=Math.max(0,current.length-1);
      for(const [name,seq] of [['全 C',calls],['全 P',puts],['C / P 各半',balancedOptions(calls,puts,count,quotes)],['其他期货',futures.filter(r=>r.symbol!==month)]]){
        const quick=button(bar,name,()=>{
          const dates=dateFields.read(month);if(dates.error)return;
          current.slice(1).forEach((chart,i)=>assignSymbol(chart,seq[i]?.symbol||'',seq[i]?.symbol?dates.range||null:null));
          if(!historicalMonth)assignSymbol(current[0],month,dates.range||null);
          savePage();renderInspector();menu.close();
        });
        quick.disabled=!ready||!count||!seq.length;
      }
    }
    const slots=charts.filter(chart=>chart!==panels[0]);
    if(batch)for(const [name,seq] of [['全 C',calls],['全 P',puts],['C / P 各半',balancedOptions(calls,puts,slots.length,quotes)],['其他期货',futures.filter(r=>r.symbol!==month)]]){
      const b=button(actions,name,()=>{
        if(owner!==page)return;
        if(!historicalMonth&&charts.includes(panels[0]))draft[charts.indexOf(panels[0])]=month;slots.forEach((p,i)=>{draft[charts.indexOf(p)]=seq[i]?.symbol||''});render();
      });b.disabled=!ready||!seq.length||!slots.length;b.title=historicalMonth?'填充附图':'主图使用 '+month+'，按成交量填充附图';
    }
    for(const [label,items] of [['期货',futures],['看涨 C',calls],['看跌 P',puts]]){
      const col=element(grid,'section');element(col,'h4',label);
      if(month&&label!=='期货'&&!items.length)element(col,'small',(historicalMonth?'该月份无对应期权':ready?'暂无已确认有成交的合约':'正在读取本月成交量'));
      for(const row of items){
        const b=button(col,row.symbol.split('.')[1],()=>{if(owner!==page)return;
          if(batch){stage(row.symbol);if(row.kind==='future'&&month!==row.symbol)readMonth(row.symbol);return}
          if(row.kind==='future'&&month!==row.symbol){readMonth(row.symbol);return}
          if(install(target,row.symbol))menu.close();
        });
        b.classList.toggle('active',row.symbol===month);const q=quotes[row.symbol];element(b,'small',row.expired?'已到期 · 历史行情':(q?.volumeDay?q.volumeDay+' 日线量 ':'量 ')+(q?.volume?.toLocaleString()??'—'));
      }
    }
    if(!batch&&month&&!historicalMonth)button(targets,'将 '+month+' 放入'+(target===panels[0]?'主图':'所选附图'),()=>{if(install(target,month))menu.close()});
  }
  async function readMonth(symbol){
    const token=++version;
    const saved=monthSnapshots.get(symbol);
    month=symbol;
    ready=!!saved && Date.now()-saved.at<5000;
    if(ready)quotes={...quotes,...saved.quotes};
    render();
    if(ready){status.textContent='按最近 5 秒内读取的成交量排序';return}
    status.textContent='读取本月成交量…';
    try{
      const params=new URLSearchParams({underlying:symbol});
      let j=await fetchMonthQuotes(params);
      if(token!==version||!menu.open||owner!==page)return;
      if(!j.ok)throw Error(j.error);
      quotes={...quotes,...j.quotes};ready=true;render();
      if(Object.values(j.quotes).some(q=>q.volume==null)){
        status.textContent='已显示有成交的合约 · 正在补充日线量';
        params.set('rank','1');
        j=await fetchMonthQuotes(params);
        if(token!==version||!menu.open||owner!==page)return;
        if(!j.ok)throw Error(j.error);
        quotes={...quotes,...j.quotes};
      }
      monthSnapshots.delete(symbol);
      monthSnapshots.set(symbol,{at:Date.now(),quotes:j.quotes});
      if(monthSnapshots.size>32)monthSnapshots.delete(monthSnapshots.keys().next().value);
      ready=true;render();
      const missing=Object.values(j.quotes).filter(q=>q.volume==null).length;
      status.textContent='本月有成交的期权按量排序'+(missing?' · '+missing+' 个合约暂无成交量':'');
    }catch(e){if(token===version)status.textContent=(ready?'已保留首批报价，补读失败：':'读取失败：')+e.message}
  }
  let mainContracts=null, activeCategory="金属";
  const contractSpecs={};let specsRequested=false;
  function renderCategories(){
    grid.classList.add('sr-categories');
    if(!mainContracts){element(grid,'small','正在读取主力合约…');return}
    const groups={
      '金属':new Set('au ag cu al zn pb ni sn ss ao ad si lc ps pt pd bc'.split(' ')),
      '黑色':new Set('rb hc wr i j jm sf sm'.split(' ')),
      '能源化工':new Set('sc fu lu bu ru nr br l v pp eg eb pg bz ta ma fg sa pf sh px pr pl ur zc'.split(' ')),
      '农产品':new Set('a b c cs m y p rr jd lh cf sr oi rm ap cj pk so wh pm ri lr jr rs'.split(' ')),
      '金融':new Set('if ih ic im t tf ts tl'.split(' ')),
    };
    const exchangeNames={SHFE:'上期所',DCE:'大商所',CZCE:'郑商所',CFFEX:'中金所',INE:'上期能源',GFEX:'广期所'};
    const categorized={};
    for(const item of mainContracts){
      const name=Object.keys(groups).find(key=>groups[key].has(item.code.toLowerCase()))||'其他';
      ((categorized[name]??={})[item.exchange]??=[]).push(item);
    }
    const tabs=element(grid,'nav',undefined,'sr-category-tabs');
    const combined=button(tabs,'组合',()=>{activeCategory='组合';render()});
    combined.classList.toggle('active',activeCategory==='组合');
    for(const category of ['金属','黑色','能源化工','农产品','金融','其他']){
      if(!categorized[category])continue;
      const count=Object.values(categorized[category]).reduce((sum,items)=>sum+items.length,0);
      const tab=button(tabs,category+' '+count,()=>{activeCategory=category;render()});
      tab.classList.toggle('active',category===activeCategory);
    }
    const selection=element(grid,'div',undefined,'sr-selection-status');
    element(selection,'small',selectedContracts.size?'已选 '+selectedContracts.size+' / 8 · 点击切换选择':'Ctrl / ⌘ + 点击多选 · 最多选择 8 个后按 Enter');
    if(selectedContracts.size){
      const confirm=button(selection,'显示所选',commitSelection);
      confirm.disabled=selectedContracts.size<1||selectedContracts.size>8;
    }
    if(activeCategory==='组合'){
      const ranks=element(grid,'div',undefined,'sr-ranking');
      for(const [label,sign] of [['涨幅排行',1],['跌幅排行',-1]]){
        const col=element(ranks,'section',undefined,'sr-ranking-column');element(col,'h4',label);
        const ranked=mainContracts.filter(item=>Number.isFinite(item.change)&&item.change*sign>=0)
          .sort((a,b)=>sign*(b.change-a.change));
        if(!ranked.length)element(col,'small','等待当日行情');
        for(const item of ranked){
          const card=button(col,`${item.name} ${item.symbol.split('.')[1]}　${item.change>=0?'+':''}${item.change.toFixed(2)}%`,()=>{
            if(selectedContracts.has(item.symbol))selectedContracts.delete(item.symbol);
            else if(selectedContracts.size<8)selectedContracts.add(item.symbol);
            render();
          });
          card.classList.toggle('active',selectedContracts.has(item.symbol));
        }
      }
      element(grid,'small','按主力合约相对昨结算价计算；行情未更新时显示最近报价。');
      return;
    }
    const content=element(grid,'div',undefined,'sr-category-content');
    for(const [exchange,items] of Object.entries(categorized[activeCategory]||{})){
      const block=element(content,'div',undefined,'sr-exchange-group');
      const heading=element(block,'div',undefined,'sr-exchange-heading');
      element(heading,'strong',exchangeNames[exchange]||exchange);
      element(heading,'small',exchange);
      const list=element(block,'div',undefined,'sr-category-items');
      for(const item of items.sort((a,b)=>a.code.localeCompare(b.code))){
        const card=button(list,'',event=>{
          if(event.ctrlKey||event.metaKey){
            if(selectedContracts.has(item.symbol))selectedContracts.delete(item.symbol);
            else if(selectedContracts.size<8)selectedContracts.add(item.symbol);
            const previousScroll=grid.querySelector('.sr-category-content')?.scrollTop||0;
            const menuScroll=menu.scrollTop;
            render();
            const content=grid.querySelector('.sr-category-content');
            if(content)content.scrollTop=previousScroll;
            menu.scrollTop=menuScroll;
            return;
          }
          confirmProduct(item.symbol);

        });
        card.classList.toggle('active',selectedContracts.has(item.symbol));
        element(card,'span',item.name);
        const meta=element(card,'div',undefined,'sr-contract-meta');
        element(meta,'small',item.symbol.split('.')[1]);
        const spec=element(meta,'small',undefined,'sr-contract-spec');
        spec.dataset.symbol=item.symbol;
        const value=contractSpecs[item.symbol]?.tick_value;
        spec.textContent=value==null?'—':Number(value.toFixed(4))+'元';
      }
    }
  }
  function commitSelection(){
    if(selectedContracts.size<1||selectedContracts.size>8){
      status.textContent='请选择 1 到 8 个合约';return;
    }
    if(selectedContracts.size===1){confirmProduct([...selectedContracts][0]);return}
    const name=prompt('为页面命名',page.name);
    if(name===null)return;
    if(!name.trim()){status.textContent='请输入页面名称';return}
    const dates=dateFields.read([...selectedContracts][0]);if(dates.error)return;
    applyEqualCharts([...selectedContracts],dates.range);
    page.name=name.trim();page.manualName=true;savePage();tabs();renderInspector();menu.close();
  }
  function handleSelection(event){
    if(!menu.open){document.removeEventListener('keydown',handleSelection);return}
    if(browse && selectedContracts.size && event.key==='Enter' && event.target!==input){
      event.preventDefault();event.stopPropagation();commitSelection();
    }
  }
  document.addEventListener('keydown',handleSelection);
  const rankRefresh=setInterval(async()=>{
    if(!browse||activeCategory!=='组合'||!menu.open||owner!==page)return;
    try{
      const response=await fetch('/api/main-contracts');const data=await response.json();
      if(data.ok&&browse&&activeCategory==='组合'&&menu.open&&owner===page){
        mainContracts=data.contracts;const scroll=grid.querySelector('.sr-ranking')?.scrollTop||0;
        render();const ranking=grid.querySelector('.sr-ranking');if(ranking)ranking.scrollTop=scroll;
      }
    }catch{}
  },5000);
  menu.addEventListener('close',()=>{document.removeEventListener('keydown',handleSelection);clearInterval(rankRefresh)},{once:true});
  if(browse){
    fetch('/api/main-contracts').then(r=>r.json()).then(data=>{
      if(!data.ok)throw Error(data.error);
      mainContracts=data.contracts;
      if(browse&&menu.open&&owner===page)render();
      if(!specsRequested){
        specsRequested=true;
        const loadSpecs=async()=>{
          for(let attempt=0;attempt<5;attempt++){
            const missing=mainContracts.filter(item=>!contractSpecs[item.symbol]);
            if(!missing.length||!menu.open||owner!==page)return;
            const params=new URLSearchParams();missing.forEach(item=>params.append('symbol',item.symbol));
            try{
              const result=await(await fetch('/api/contract-specs?'+params)).json();
              if(result.ok)Object.assign(contractSpecs,result.specs);
              for(const label of grid.querySelectorAll('.sr-contract-spec')){
                const value=contractSpecs[label.dataset.symbol]?.tick_value;
                label.textContent=value==null?'—':Number(value.toFixed(4))+'元';
              }
            }catch{}
            await new Promise(resolve=>setTimeout(resolve,1000));
          }
        };
        loadSpecs();
      }
    }).catch(error=>{if(browse)status.textContent='主力合约读取失败：'+error.message});
  }
  async function searchRows(){
    browse=false;grid.classList.remove('sr-categories');
    const token=++version;ready=false;rows=[];month='';quotes={};exact=null;render();status.textContent='查找合约…';
    try{
      const j=await(await fetch('/api/contracts?q='+encodeURIComponent(input.value.trim()))).json();
      if(token!==version||owner!==page)return;if(!j.ok)throw Error(j.error);
      rows=j.contracts.concat(j.historical_options||[]);exact=j.matched_contract;
      if(exact?.expired&&exact.kind==='future'){
        month=exact.symbol;ready=true;
        render();status.textContent=month+' · 已到期，可选择该月份的看涨或看跌期权';
        return;
      }
      if(exact){
        render();status.textContent='已找到对应期权，可直接选择';
        return;
      }
      if(choosingProduct){
        const first=j.requested_symbol||rows.find(r=>r.kind==='future')?.symbol;
        if(first){confirmProduct(first);return}
      }
      const base=rows.find(r=>r.symbol===target.symbol)?.underlying;
      const optionMonths=new Set(rows.filter(r=>r.kind==='option').map(r=>r.underlying));
      const first=j.requested_symbol||base||(optionMonths.has(target.symbol)?target.symbol:null)||rows.find(r=>optionMonths.has(r.symbol))?.symbol||rows.find(r=>r.kind==='future')?.symbol;
      if(first)await readMonth(first);else status.textContent='没有可选月份';
    }catch(e){if(token===version)status.textContent=e.message}
  }
  button(searchRow,'搜索',searchRows);input.onkeydown=e=>{if(e.key==='Enter')searchRows()};
  searchRow.classList.add('sr-searchbar');const finish=element(searchRow,'span',undefined,'sr-desk-finish');
  if(batch)button(finish,'应用整页',()=>{
    if(page!==owner)return;
    const dates=dateFields.read(draft.find(Boolean)||month);if(dates.error)return;
    if(syncView)syncToggle(syncView.owner);
    charts.forEach((chart,i)=>{
      assignSymbol(chart,draft[i],draft[i]?dates.range||null:null);
      applyPageDays(chart,page.days||'1');
    });
    savePage();renderInspector();menu.close();
  });
  button(finish,batch?'取消':'完成',()=>menu.close());render();
  if(input.value)searchRows();else input.focus();
}

// Keep an open list current without replacing controls under the pointer.
let paletteSignature='';
setInterval(()=>{
  if(palette.hidden||!paletteOwner||palette.classList.contains('drawing')||palette.matches(':hover'))return;
  const next=linesOf(paletteOwner).map(l=>l.id+'@'+lineName(paletteOwner,l)).join('|');
  if(next!==paletteSignature){paletteSignature=next;renderPalette()}
},750);
window.addEventListener('resize',()=>{renderInspector();for(const box of [palette,inspector])if(!box.hidden){const r=box.getBoundingClientRect();positionBox(box,r.left,r.top)}});

const archiveFormat='structure-reminder-archive';
const archiveLimit=128*1024*1024;
function archiveDb(){
  return archiveDbPromise??=new Promise((resolve,reject)=>{
    const request=indexedDB.open('structure-reminder-archives',1);
    request.onupgradeneeded=()=>request.result.createObjectStore('pages');
    request.onsuccess=()=>resolve(request.result);
    request.onerror=()=>reject(request.error);
  }).catch(error=>{archiveDbPromise=null;throw error});
}
async function archiveStorage(id,payload){
  const db=await archiveDb();
  return new Promise((resolve,reject)=>{
    const transaction=db.transaction('pages',payload?'readwrite':'readonly'),store=transaction.objectStore('pages');
    const request=payload?store.put(payload,id):store.get(id);
    transaction.oncomplete=()=>resolve(request.result);
    transaction.onerror=transaction.onabort=()=>reject(transaction.error||Error('本地存档读写失败'));
  });
}
async function readArchivedSeries(owner,symbol,period,days,dates){
  const id=owner.archiveId;
  let payload=archiveMemory.get(id);
  const needsLoad=!payload;
  if(needsLoad){
    payload=archiveStorage(id);
    archiveMemory.set(id,payload);
  }
  try{payload=await payload}
  catch(error){if(needsLoad)archiveMemory.delete(id);throw error}
  if(!payload)throw Error('找不到此页的本地行情存档，请重新导入');
  if(needsLoad)Object.assign(productNames,payload.productNames);
  const key=seriesKey(symbol,period,days,dates);
  const entry=payload.entries[key];
  if(entry)return entry;
  const definition=DerivedSeries.parse(symbol);
  if(definition){
    const entries={};
    for(const source of definition.sources)entries[source]=await readArchivedSeries(owner,source,period,days,dates);
    return DerivedSeries.combine(definition,entries,period);
  }
  throw Error('存档未包含 '+DerivedSeries.label(symbol)+' · '+(supportPeriodLabels[period]||period));
}
function archiveView(chart){
  return {
    ...chart.config,
    mergeViewport:chart.mergeViewport??null,mergeY:chart.mergeY??null,mergeAxis:chart.mergeAxis??null
  };
}
function archiveEntry(entry){
  return {bars:entry?.bars||[],quote:entry?.quote||{},note:entry?.note||entry?.data_note||'',partial:Boolean(entry?.partial),at:Date.now()};
}
async function captureArchive(onProgress){
  savePage();
  const owner=page,visible=visiblePanels();
  const pageCopy=structuredClone(owner);
  const selected=visible.map(chart=>panels.indexOf(chart));
  pageCopy.charts=pageCopy.charts.map((chart,i)=>selected.includes(i)?structuredClone(archiveView(panels[i])):null);
  delete pageCopy.modeCharts;delete pageCopy.splitHistory;delete pageCopy.archiveId;
  const requests=new Map(),entries=Object.create(null),missing=[];
  function add(layer,entry){
    if(!layer?.symbol)return;
    const {symbol,period,days,dates}=layer,key=seriesKey(symbol,period,days,dates);
    if(!requests.has(key)||entry?.bars?.length)requests.set(key,{layer,entry:entry?archiveEntry(entry):undefined});
    const definition=DerivedSeries.parse(symbol);
    for(const source of definition?.sources||[]){
      const sourceKey=seriesKey(source,period,days,dates);
      const cached=seriesCache.get(definition.mode==='spread'&&!dates?'spread-leg|'+sourceKey:sourceKey);
      if(!requests.has(sourceKey))requests.set(sourceKey,{layer:{symbol:source,period,days,dates},entry:cached?archiveEntry(cached):undefined});
    }
  }
  for(const chart of visible){
    const active=chartLayer(chart);
    if(active){
      const cached=seriesCache.get(seriesKey(active.symbol,active.period,active.days,active.dates));
      const bars=chart.replay?chart.bars:chart.allBars||chart.bars;
      if(chart.replay&&chart.bars.length)pageCopy.charts[panels.indexOf(chart)].range=null;
      add(active,{...cached,bars,quote:chart.quote,note:chart.dataNote});
    }
    for(const layer of chart.config.mergeLayers||[])add(layer,chart.mergeData?.get(layer));
    for(const [period,entry] of Object.entries(chart.overlayData||{})){
      add({symbol:chart.symbol,period,days:Number(chart.el.querySelector('.days').value)||3,dates:chart.config.otmDates},entry);
    }
  }
  const image=await captureArchiveImage(visible);
  const stored=owner.archiveId?await (archiveMemory.get(owner.archiveId)||archiveStorage(owner.archiveId)):null;
  const jobs=[...requests],total=jobs.length;
  let done=0;
  const completed=async()=>{
    while(jobs.length){
      const [key,{layer,entry}]=jobs.shift();
      let result=entry||stored?.entries[key];
      const {symbol,period,days,dates}=layer;
      if((!result?.bars.length||result.partial)&&!owner.archiveId&&!DerivedSeries.parse(symbol)){
        try{result=archiveEntry(dates?await readSeries(symbol,period,days,()=>true,dates,undefined,owner):await loadBars(symbol,period,days))}
        catch(error){result={...archiveEntry(result),partial:true,note:error.message}}
      }
      if(!result?.bars.length||result.partial||result.note?.includes('仅显示区间内可用数据')){
        const first=result?.bars[0],last=result?.bars.at(-1);
        missing.push(DerivedSeries.label(symbol)+' · '+supportPeriodLabels[period]+
          (first&&last?'（'+archiveDate(first.ts)+' 至 '+archiveDate(last.ts)+'，'+result.bars.length+' 条）':'（无数据）'));
      }
      if(result)entries[key]={...result,partial:false};
      onProgress(++done,total);
    }
  };
  await Promise.all(Array.from({length:3},completed));
  return {payload:{page:pageCopy,entries,missing:[...new Set(missing)],productNames,
    fontScale:Number(document.documentElement.style.zoom||1)*100,crosshairSync:model.crosshairSync!==false,
    fraction:dataFraction(),exportedAt:new Date().toISOString()},image};
}
function archiveDate(timestamp){
  return new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(timestamp*1000);
}
function captureArchiveImage(charts){
  const origin=workspace.getBoundingClientRect(),canvas=document.createElement('canvas');
  const scale=Math.min(window.devicePixelRatio||1,4096/Math.max(1,origin.width,origin.height));
  canvas.width=Math.max(1,Math.round(origin.width*scale));canvas.height=Math.max(1,Math.round(origin.height*scale));
  const ctx=canvas.getContext('2d');ctx.scale(scale,scale);
  ctx.fillStyle='#d9cbb4';ctx.fillRect(0,0,origin.width,origin.height);
  function drawText(node,base,x,y){
    const style=getComputedStyle(node),r=node.getBoundingClientRect();
    if(style.display==='none'||!r.width||!r.height)return;
    ctx.save();
    ctx.beginPath();ctx.rect(x+r.left-base.left,y+r.top-base.top,r.width,r.height);ctx.clip();
    ctx.fillStyle=style.color;
    const fontScale=r.height/Math.max(1,node.offsetHeight)||1;
    ctx.font=style.fontWeight+' '+(parseFloat(style.fontSize)*fontScale)+'px '+style.fontFamily;
    ctx.textBaseline='middle';
    ctx.fillText(node.textContent,x+r.left-base.left,y+r.top-base.top+r.height/2);
    ctx.restore();
  }
  for(const chart of charts){
    const plot=chart.canvas.getBoundingClientRect(),cell=chart.el.getBoundingClientRect();
    if(!plot.width||!plot.height)continue;
    const x=cell.left-origin.left,y=cell.top-origin.top;
    ctx.save();ctx.translate(x,y);ctx.scale(cell.width/plot.width,cell.height/plot.height);ctx.translate(-x,-y);
    ctx.drawImage(chart.canvas,x,y,plot.width,plot.height);
    for(const node of chart.el.querySelectorAll('.watermark,.sr-merge-heading,.sr-chart-progress span,.derived-history-summary,.legend')){
      if(node.matches('.legend')&&node.children.length){
        for(const item of node.childNodes){
          if(item.nodeType===1)drawText(item,plot,x,y);
          else if(item.textContent.trim()){
            const range=document.createRange();range.selectNode(item);
            const rect=range.getBoundingClientRect(),style=getComputedStyle(node);
            ctx.fillStyle=style.color;ctx.font=style.fontSize+' '+style.fontFamily;ctx.textBaseline='middle';
            ctx.fillText(item.textContent,x+rect.left-plot.left,y+rect.top-plot.top+rect.height/2);
          }
        }
      }else drawText(node,plot,x,y);
    }
    for(const bar of chart.el.querySelectorAll('.sr-chart-heading progress')){
      const r=bar.getBoundingClientRect();if(!r.width||!r.height)continue;
      const left=x+r.left-plot.left,top=y+r.top-plot.top;
      ctx.fillStyle='#dfd1b8';ctx.fillRect(left,top,r.width,r.height);
      ctx.fillStyle='#896b34';ctx.fillRect(left,top,r.width*bar.value/bar.max,r.height);
    }
    ctx.restore();
  }
  return new Promise((resolve,reject)=>canvas.toBlob(blob=>blob?resolve(blob):reject(Error('无法生成图片')),'image/png'));
}
async function archiveChecksum(payload){
  const bytes=new TextEncoder().encode(JSON.stringify(payload));
  const digest=await crypto.subtle.digest('SHA-256',bytes);
  return [...new Uint8Array(digest)].map(byte=>byte.toString(16).padStart(2,'0')).join('');
}
async function makeArchivedHtml(archive){
  const response=await fetch('/');
  if(!response.ok)throw Error('读取图表模板失败');
  const template=await response.text();
  const tags=[...template.matchAll(/<link rel="stylesheet" href="([^"]+)">|<script src="([^"]+)"><\/script>/g)];
  const parts=await Promise.all(tags.map(async ([tag,css,js])=>{
    const asset=await fetch(css||js);if(!asset.ok)throw Error('读取图表资源失败：'+(css||js));
    const content=await asset.text();
    return [tag,css?'<style>'+content+'</style>':'<script>'+content.replace(/<\/script/gi,'<\\/script')+'<'+'/script>'];
  }));
  let html=template;
  for(const [tag,inline] of parts)html=html.replace(tag,()=>inline);
  const data=JSON.stringify(archive).replace(/</g,'\\u003c');
  const bootstrap='<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; img-src data:; connect-src \'none\'">'+
    '<script type="application/json" id="structure-archive-data">'+data+'<'+'/script>'+
    '<script>window.STRUCTURE_ARCHIVE_VIEWER=JSON.parse(document.getElementById("structure-archive-data").textContent).payload;<'+'/script>';
  return new Blob([html.replace('<head>','<head>'+bootstrap)],{type:'text/html;charset=utf-8'});
}
function verifyArchiveShape(payload){
  const {page:saved,entries}=payload||{};
  if(!saved||typeof saved.name!=='string'||!Array.isArray(saved.charts)||!saved.charts.length||
      saved.charts.length>256||!entries||typeof entries!=='object'||Array.isArray(entries))throw Error('存档缺少页面或行情数据');
  const validTree=(tree,depth=0)=>{
    if(depth>32)return false;
    if(Number.isInteger(tree))return tree>=0&&tree<saved.charts.length&&!!saved.charts[tree];
    return tree&&['row','column'].includes(tree.axis)&&validTree(tree.a,depth+1)&&validTree(tree.b,depth+1);
  };
  if(saved.layout==='free'?!validTree(saved.tree):!layoutCounts[saved.layout])throw Error('存档布局无效');
  for(const entry of Object.values(entries)){
    if(!entry||!Array.isArray(entry.bars)||entry.bars.some(bar=>!bar||![bar.ts,bar.open,bar.high,bar.low,bar.close].every(Number.isFinite)))
      throw Error('存档包含无效的行情记录');
  }
}
async function importArchive(file){
  if(!file||file.size>archiveLimit)throw Error('文件过大或未选择文件');
  const text=await file.text();
  const embedded=text.match(/<script type="application\/json" id="structure-archive-data">([\s\S]*?)<\/script>/);
  const archive=JSON.parse(embedded?embedded[1]:text);
  if(archive.format!==archiveFormat||archive.version!==1)throw Error('请选择 5351 导出的 HTML 或数据备份');
  if(archive.sha256!==await archiveChecksum(archive.payload))throw Error('文件校验失败，请使用另一份备份');
  verifyArchiveShape(archive.payload);
  const id=crypto.randomUUID(),payload=archive.payload;
  await archiveStorage(id,payload);
  archiveMemory.set(id,payload);
  Object.assign(productNames,payload.productNames);
  const restored=structuredClone(payload.page);
  Object.assign(restored,{id,archiveId:id,manualName:true});
  model.pages.push(restored);switchPage(restored);
}
async function recalculateArchive(owner){
  const id=owner.archiveId,original=await (archiveMemory.get(id)||archiveStorage(id));
  if(!original)throw Error('找不到本地存档');
  const entries={...original.entries};
  let updated=0,skipped=0;
  for(const [key,previous] of Object.entries(original.entries)){
    const [symbol,period,range]=key.split('|'),definition=DerivedSeries.parse(symbol);
    if(!definition)continue;
    const input={};
    for(const source of definition.sources)input[source]=entries[source+'|'+period+'|'+range];
    if(definition.sources.some(source=>!input[source]?.bars.length)){skipped++;continue}
    const result=DerivedSeries.combine(definition,input,period);
    if(range.includes('/')){
      const [from,to]=range.split('/');
      const start=Date.parse(from+'T00:00:00+08:00')/1000,end=Date.parse(to+'T00:00:00+08:00')/1000+86400;
      result.bars=result.bars.filter(bar=>bar.ts>=start&&bar.ts<end);
    }
    if(!result.bars.length&&previous.bars.length){skipped++;continue}
    entries[key]=archiveEntry(result);updated++;
  }
  if(updated){
    const payload={...original,entries};
    await archiveStorage(id,payload);
    archiveMemory.set(id,payload);
    if(page===owner){
      for(const chart of visiblePanels()){
        chart.mergeData=null;refresh(chart);
      }
    }
  }
  return {updated,skipped};
}
function archiveDesk(){
  openMenu('保存 / 导入');
  const owner=page,body=section(),actions=element(body,'div',undefined,'sr-row');
  const result=element(body,'div',undefined,'sr-row'),status=element(body,'p');
  status.setAttribute('role','status');
  const urls=[];
  function clearDownloads(){for(const url of urls.splice(0))URL.revokeObjectURL(url);result.replaceChildren()}
  menu.addEventListener('close',clearDownloads,{once:true});
  function download(blob,name,label){
    const url=URL.createObjectURL(blob);urls.push(url);
    const link=element(result,'a',label,'sr-archive-download');link.href=url;link.download=name;
  }
  const save=button(actions,'保存当前页',async()=>{
    if(owner!==page)return;
    save.disabled=true;clearDownloads();status.textContent='正在收集图表和行情…';
    try{
      const {payload,image}=await captureArchive((done,total)=>{
        status.textContent='已检查 '+done+' / '+total+' 路行情';
      });
      const archive={format:archiveFormat,version:1,payload,sha256:await archiveChecksum(payload)};
      const html=await makeArchivedHtml(archive);
      if(!result.isConnected||!menu.open)return;
      const name=(payload.page.name.replace(/[^\p{L}\p{N} _-]/gu,'_')||'图表')+'_'+archiveDate(Date.parse(payload.exportedAt)/1000);
      download(image,name+'.png','下载图片');
      download(html,name+'.html','下载离线 HTML');
      download(new Blob([JSON.stringify(archive)],{type:'application/json'}),name+'.structure.json','下载数据备份');
      status.textContent=payload.missing.length?'以下行情未完整保存：'+payload.missing.join('、'):'已准备好图片、离线 HTML 和数据备份';
    }catch(error){status.textContent='保存失败：'+error.message}
    finally{save.disabled=false}
  });
  save.disabled=!owner;
  const file=element(actions,'input');file.type='file';file.accept='.html,.json';file.hidden=true;
  file.setAttribute('aria-label','选择存档文件');
  const load=button(actions,'导入文件',()=>file.click());
  file.onchange=async()=>{
    const chosen=file.files[0];if(!chosen)return;
    load.disabled=true;status.textContent='正在验证文件和恢复页面…';
    try{await importArchive(chosen);menu.close();renderInspector()}
    catch(error){status.textContent='导入失败：'+error.message}
    finally{load.disabled=false;file.value=''}
  };
  if(owner?.archiveId){
    const recalc=button(actions,'用存档重算',async()=>{
      recalc.disabled=true;status.textContent='正在用存档中的原始行情重算…';
      try{
        const {updated,skipped}=await recalculateArchive(owner);
        status.textContent='已重算 '+updated+' 路'+(skipped?'，'+skipped+' 路缺少可用原始行情或无法对齐':'');
      }catch(error){status.textContent='重算失败：'+error.message}
      finally{recalc.disabled=false}
    });
  }
  if(owner)button(actions,'管理 / 删除页',()=>{clearDownloads();managePages()});
  done();
}

function managePages(){
  openMenu('管理页面');const selected=new Set();
  const list=section(),foot=section(),feedback=element(foot,'small');
  const remove=button(foot,'删除所选',async()=>{
    remove.disabled=true;
    try{
      await requestRules();const own=ruleList.filter(r=>selected.has(r.page));
      if(!confirm('删除 '+selected.size+' 个页面和 '+own.length+' 条关联提醒？'))return;
      const ids=[...selected];
      await queuePageDeletion(()=>deletePageWithUndo(ids));
      menu.close();
    }catch(e){feedback.textContent='删除未完成：'+e.message}
    finally{remove.disabled=!selected.size}
  });remove.disabled=true;
  for(const item of model.pages){
    const label=element(list,'label',undefined,'sr-page-choice'),check=element(label,'input');
    check.type='checkbox';check.disabled=isPinnedPage(item);
    label.append(item.name+(check.disabled?' · 默认页':'')+(item===page?' · 当前':''));
    check.onchange=()=>{if(check.checked)selected.add(item.id);else selected.delete(item.id);remove.disabled=!selected.size;remove.textContent='删除所选（'+selected.size+'）'};
  }
  done();
}

// Calculated pages share the history cache, but each chart owns its two-leg identity.
// Spread history and subsequent updates use the same SDK subscription per leg.
const spreadLoads=new Map();
async function spreadLeg(source,period,days){
  const key='spread-leg|'+seriesKey(source,period,days);
  const old=seriesCache.get(key);
  if(old&&Date.now()-old.at<850)return old;
  if(spreadLoads.has(key))return spreadLoads.get(key);
  const job=(async()=>{
    const query=new URLSearchParams({symbol:source,period,days});
    const after=old?.bars.at(-2)?.ts;
    if(after)query.set('after',after);
    const data=await (await fetch('/api/bars?'+query,{signal:AbortSignal.timeout(30000)})).json();
    if(!data.ok)throw Error(source+' · '+data.error);
    let bars=data.bars;
    if(after){
      bars=bars.length?old.bars.filter(b=>b.ts<bars[0].ts).concat(bars).slice(-10000):old.bars;
    }
    const entry={bars,quote:data.quote,at:Date.now()};
    seriesCache.delete(key);seriesCache.set(key,entry);
    if(seriesCache.size>96)seriesCache.delete(seriesCache.keys().next().value);
    return entry;
  })().finally(()=>spreadLoads.delete(key));
  spreadLoads.set(key,job);
  return job;
}
const derivedProgressJobs=new Map();
async function readDerivedSeries(symbol,period,days,needed=()=>true,dates,onSource){
  const key=seriesKey(symbol,period,days,dates),old=seriesCache.get(key);
  if(old&&Date.now()-old.at<850)return old;
  if(pending.has(key)){
    const progress=derivedProgressJobs.get(key);
    if(progress&&onSource){progress.listeners.add(onSource);onSource(progress.complete)}
    return pending.get(key);
  }
  const progress={complete:0,listeners:new Set(onSource?[onSource]:[])};
  derivedProgressJobs.set(key,progress);
  const job=(async()=>{
    const definition=DerivedSeries.parse(symbol),entries={};
    await Promise.all(definition.sources.map(async source=>{
      const entry=dates?await fetchDatedSeries(source,period,dates):
        definition.mode==='spread'&&Number(period)>0?await spreadLeg(source,period,days):await fetchSeries(source,period,days);
      entries[source]=dates&&!historyIncludesToday(dates)?{...entry,quote:{price_tick:entry.quote?.price_tick}}:entry;
      if(!entry.partial){
        progress.complete++;
        progress.listeners.forEach(listener=>listener(progress.complete));
      }
    }));
    const result=DerivedSeries.combine(definition,entries,period);
    if(Object.values(entries).every(entry=>entry.quote?.expired))result.quote.expired=true;
    result.partial=Object.values(entries).some(entry=>entry.partial);
    result.historyError=Object.values(entries).find(entry=>entry.historyError)?.historyError;
    if(dates){
      const from=Date.parse(dates.from+'T00:00:00+08:00')/1000,to=Date.parse(dates.to+'T00:00:00+08:00')/1000+86400;
      result.bars=result.bars.filter(bar=>bar.ts>=from&&bar.ts<to);
    }
    if(dates)result.note=[...new Set(Object.values(entries).map(entry=>entry.note).filter(Boolean))].join(' · ');
    return cacheSeries(key,result);
  })().finally(()=>{pending.delete(key);derivedProgressJobs.delete(key)});
  pending.set(key,job);return job;
}

function selectPageProduct(symbol,dates){
  page.product=symbol;page.multiProduct=false;page.mode='kline';
  assignSymbol(panels[0],symbol,dates||null);savePage();menu.close();
  slot=0;mode='页面';inspector.hidden=false;renderInspector();
}
function changePageMode(next){
  const current=page.mode||'kline';
  if(current===next||page.multiProduct&&!['kline','mix'].includes(next))return;
  savePage();
  page.product ||= panels.map(p=>p.symbol).find(s=>s&&!s.startsWith('@'))?.match(/^[A-Z]+\.[A-Za-z]+\d{3,4}/)?.[0]||'';
  const snapshots=page.modeCharts??={};snapshots[current]=structuredClone(page.charts);
  if(next==='mix'){
    panels.forEach(p=>{p.config.mode=chartMode(p)});
    page.mode='mix';savePage();tabs();renderInspector();return;
  }
  restoring=true;
  if(syncView)syncToggle(syncView.owner);
  for(const p of [...panels])destroyPanel(p);
  page.mode=next;page.charts=structuredClone(snapshots[next]||[]);
  layout(page.layout);panels.forEach(setup);restoring=false;
  if(!page.manualName&&!page.multiProduct)page.name=pageLabel(page);
  slot=0;selectedSlots.clear();selectedSlots.add(0);palette.hidden=true;paletteOwner=null;
  savePage();tabs();renderInspector();
}
function optionOverlayColor(side){return side==='P'?'#316da1':side==='C'?'#b74a43':'#a27e39'}
function showOptionLegend(legend,bar){
  if(bar.gap){legend.textContent='暂无对应期权报价';return}
  legend.replaceChildren();
  for(const side of ['P','C','合计']){
    const label=element(legend,'span',side+' '+Number((side==='合计'?bar.close:bar[side]).toFixed(5))+'   ');
    label.style.color=optionOverlayColor(side);
  }
}
function drawOptionOverlay(view,ctx,legend,left,cw,yy){
  for(const side of ['P','C','合计']){
    const field=side==='合计'?'close':side;
    ctx.strokeStyle=optionOverlayColor(side);ctx.lineWidth=1.4;ctx.beginPath();
    view.forEach((bar,i)=>{if(!bar.gap)ctx[i===0||view[i-1].gap?'moveTo':'lineTo'](left+(i+.5)*cw,yy(bar[field]))});
    if(view.length===1){
      ctx.fillStyle=ctx.strokeStyle;ctx.arc(left+cw/2,yy(view[0][field]),2,0,Math.PI*2);ctx.fill();
    }else ctx.stroke();
  }
  showOptionLegend(legend,view.at(-1));
  legend.prepend('图末 '+new Date(view.at(-1).ts*1000).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false})+'  ');
}
function cageStrikeGrid(chain,price){
  const strikes=[...new Set(chain.map(row=>row.strike))].sort((a,b)=>a-b);
  const firstHigher=strikes.findIndex(strike=>strike>price);
  const right=firstHigher<0?strikes.length-1:Math.max(1,firstHigher);
  const left=strikes[right-1];
  return {step:strikes[right]-left,left};
}
function placeOtmCages(targets,symbols,dates){
  savePage();
  let charts=targets;
  if(symbols.length>1){
    const extra=symbols.length-charts.length;
    if(extra>0){
      const first=charts[0],firstId=panels.indexOf(first);
      const fresh=Array.from({length:extra},(_,i)=>panels.length+i);
      const split=(ids,depth=0)=>{
        if(ids.length===1)return ids[0];
        const mid=Math.ceil(ids.length/2);
        return {axis:depth%2?'column':'row',a:split(ids.slice(0,mid),depth+1),b:split(ids.slice(mid),depth+1)};
      };
      const replace=node=>typeof node==='number'?(node===firstId?split([firstId,...fresh]):node):
        {...node,a:replace(node.a),b:replace(node.b)};
      if(page.layout!=='free')page.tree=mergeTree(visiblePanels());
      rememberSplit();
      page.tree=replace(page.tree);
      layout('free');panels.forEach(setup);
      charts=[...charts,...fresh.map(id=>panels[id])];
      for(const id of fresh)setPeriod(panels[id],periodOf(first));
    }
    charts=charts.slice(0,symbols.length);
  }
  charts.forEach((chart,i)=>{
    if(page.mode==='mix'&&chartMode(chart)!=='otm'){
      (chart.config.modeSymbols??={})[chartMode(chart)]=chart.symbol;
      chart.config.mode='otm';
    }
    assignSymbol(chart,symbols[i]||symbols[0],dates);
  });
  savePage();tabs();renderInspector();
  return charts;
}
function cageContractYear(symbol){
  const code=symbol.match(/^[A-Za-z]+\.[A-Za-z]+(\d{3,4})/)?.[1];
  const current=Number(new Intl.DateTimeFormat('en',{year:'numeric',timeZone:'Asia/Shanghai'}).format(Date.now()));
  if(!code)return current;
  if(code.length===4)return 2000+Number(code.slice(0,2));
  const year=Math.floor(current/10)*10+Number(code[0]);
  return [year-10,year,year+10].sort((a,b)=>Math.abs(a-current)-Math.abs(b-current))[0];
}
function cageDate(text,year){
  const parts=text.trim().match(/^(?:(\d{4})[-.\/])?(\d{1,2})[-.\/](\d{1,2})$/);
  if(!parts)return null;
  const y=Number(parts[1]||year),m=Number(parts[2]),d=Number(parts[3]);
  const date=new Date(Date.UTC(y,m-1,d));
  if(date.getUTCFullYear()!==y||date.getUTCMonth()!==m-1||date.getUTCDate()!==d)return null;
  return date.toISOString().slice(0,10);
}
const contractExpiryCache=new Map();
function readContractExpiry(symbol){
  if(!contractExpiryCache.has(symbol)){
    const job=fetch('/api/contract-expiry?'+new URLSearchParams({symbol}),{signal:AbortSignal.timeout(35000)})
      .then(response=>response.json()).then(data=>{
        if(!data.ok)throw Error(data.error);
        return data;
      }).catch(error=>{contractExpiryCache.delete(symbol);throw error});
    contractExpiryCache.set(symbol,job);
    if(contractExpiryCache.size>128)contractExpiryCache.delete(contractExpiryCache.keys().next().value);
  }
  return contractExpiryCache.get(symbol);
}
function configurationDates(box,initial,changed=()=>{}){
  const row=element(box,'div',undefined,'sr-row sr-date-row');
  const from=element(element(row,'label','起始日期 '),'input');
  const to=element(element(row,'label','结束日期 '),'input');
  from.placeholder='如 11.12';from.value=initial?.from||'';
  to.placeholder='如 11.24';to.value=initial?.to||'';
  const hint=element(box,'small'),message=element(box,'div');
  message.setAttribute('role','status');
  let current='',symbols=[],year=0;
  const years=new Map();
  function read(symbol=current){
    let error,range;
    if(from.value.trim()||to.value.trim()){
      const defaultYear=years.get(symbol)||cageContractYear(symbol||'');
      const start=cageDate(from.value,defaultYear),end=cageDate(to.value,defaultYear);
      if(!start||!end)error='请填写有效的起止日期，例如 11.12 和 11.24';
      else if(start>end)error='结束日期不能早于起始日期';
      else range={from:start,to:end};
    }
    message.textContent=error||'';
    return {range,error};
  }
  function show(next){
    const clean=[...new Set(next.filter(symbol=>symbol&&!symbol.startsWith('@')))];
    if(clean.join()===symbols.join())return;
    symbols=clean;current=clean[0]||'';year=cageContractYear(current);
    hint.textContent=current?'默认年份 '+year+'，日期可留空':'选定合约后可只填月日，日期也可留空';
    const expiries=new Map();
    for(const symbol of clean)readContractExpiry(symbol).then(data=>{
      if(!box.isConnected||symbols!==clean)return;
      const previousYear=years.get(current)||year;
      if(data.delivery_year)years.set(symbol,data.delivery_year);
      if(data.expired&&data.expiry)expiries.set(symbol,symbol.split('.')[1]+' 到期日 '+data.expiry);
      hint.textContent='默认年份 '+(years.get(current)||year)+'，日期可留空'+
        clean.filter(item=>expiries.has(item)).map(item=>' · '+expiries.get(item)).join('');
      if((years.get(current)||year)!==previousYear&&(from.value.trim()||to.value.trim()))changed();
    }).catch(()=>{});
  }
  from.oninput=to.oninput=()=>{read();changed()};
  hint.textContent='选定合约后可只填月日，日期也可留空';
  return {read,show};
}
function cageRangeStats(entry){
  const bars=entry.bars.filter(bar=>[bar.low,bar.high,bar.close].every(Number.isFinite));
  if(!bars.length)return {text:entry.note||'所选区间暂无可用行情'};
  const {low,high}=bars.reduce((range,bar)=>({
    low:Math.min(range.low,bar.low),high:Math.max(range.high,bar.high)
  }),{low:Infinity,high:-Infinity});
  const tick=entry.quote?.price_tick>0?entry.quote.price_tick:1;
  const width=Math.max(tick,Math.ceil((high-low)/10/tick)*tick);
  const counts=new Map();
  for(const bar of bars){
    const index=Math.min(9,Math.max(0,Math.floor((bar.close-low)/width)));
    counts.set(index,(counts.get(index)||0)+1);
  }
  const [index,count]=[...counts].sort((a,b)=>b[1]-a[1]||a[0]-b[0])[0];
  const number=value=>Number(value.toFixed(8));
  const minutes=count*5;
  const duration=minutes>=60?Math.floor(minutes/60)+' 小时 '+minutes%60+' 分钟':minutes+' 分钟';
  const lower=low+index*width,upper=Math.min(high,low+(index+1)*width);
  return {
    midpoint:number((lower+upper)/2),
    text:'最低 '+number(low)+' · 最高 '+number(high)+' · 停留最久 '+number(lower)+'–'+
      number(upper)+'（约 '+duration+'，按 5 分钟收盘价分段估算）'+(entry.note?' · '+entry.note:'')
  };
}
function openOtmBatch(p){
  const owner=page,auto=['1','free'].includes(owner.layout),draft=owner.otmBatch||{};
  const savedTargets=(draft.slots||[]).map(i=>panels[i]).filter(chart=>chart&&!chart.el.hidden&&chartMode(chart)==='otm');
  const targets=new Set(savedTargets.length?savedTargets:[p,...selectedCharts()]);
  openMenu('虚值 · 批量配置');
  menu.classList.add('contract-desk','otm-batch-desk');
  menu.addEventListener('close',()=>menu.classList.remove('contract-desk','otm-batch-desk'),{once:true});
  const preview=section();element(preview,'strong','布局预览');
  const map=element(preview,'div',undefined,'sr-map'),base=workspace.getBoundingClientRect();
  for(const chart of visiblePanels()){
    const i=panels.indexOf(chart),r=chart.el.getBoundingClientRect();
    const cell=button(map,(i?'附 '+i:'主图')+' · '+(DerivedSeries.label(chart.symbol)||'待配置'));
    cell.disabled=chartMode(chart)!=='otm';
    bindCageButton(cell,event=>{
      if(event.ctrlKey||event.metaKey){
        if(!targets.delete(chart))targets.add(chart);
        if(!targets.size)targets.add(chart);
      }else{targets.clear();targets.add(chart)}
      for(const control of map.children)control.setAttribute('aria-pressed',String(targets.has(panels[Number(control.dataset.slot)])));
      renderChoices();remember();
    });
    cell.dataset.slot=i;cell.setAttribute('aria-pressed',String(targets.has(chart)));
    Object.assign(cell.style,{left:(r.left-base.left)/base.width*100+'%',top:(r.top-base.top)/base.height*100+'%',
      width:r.width/base.width*100+'%',height:r.height/base.height*100+'%'});
  }
  const row=element(section(),'div',undefined,'sr-searchbar');
  const search=element(row,'input');search.type='search';search.placeholder='如 ag、ag2612、MA701';search.setAttribute('aria-label','品种或合约');
  search.value=draft.search||'';
  button(row,'搜索',()=>load());
  const month=element(row,'select');month.setAttribute('aria-label','标的期货合约');
  const dateSection=section(),dateRow=element(dateSection,'div',undefined,'sr-row');
  const from=element(element(dateRow,'label','起始日期 '),'input');
  const to=element(element(dateRow,'label','结束日期 '),'input');
  from.placeholder='如 11.12';from.value=draft.from||'';
  to.placeholder='如 11.24';to.value=draft.to||'';
  const expiry=element(dateSection,'small');
  const stats=element(dateSection,'p');stats.setAttribute('role','status');
  const inputRow=element(section(),'div',undefined,'sr-row');
  const priceLabel=element(inputRow,'label','参考价 '),price=element(priceLabel,'input');
  price.type='number';price.step='any';price.min='0';price.value=draft.price||'';
  const factorLabel=element(inputRow,'label','档距倍率 '),factor=element(factorLabel,'input');
  factor.type='text';factor.inputMode='numeric';factor.value=draft.factor||'1x';
  const gridInfo=element(inputRow,'strong');
  const flags=element(section(),'div',undefined,'sr-row'),previous=DerivedSeries.parse(p.symbol);
  const rawLabel=element(flags,'label'),raw=element(rawLabel,'input');raw.type='checkbox';raw.checked=draft.raw??!!previous?.ignoreIntrinsic;
  rawLabel.append(' 包含实值');
  const overlayLabel=element(flags,'label'),overlay=element(overlayLabel,'input');
  overlay.type='checkbox';overlay.checked=draft.overlay??!!previous?.overlay;overlayLabel.append(' 重叠显示 P 和 C');
  const feedback=element(section(),'p');feedback.setAttribute('role','status');
  const choices=element(section(),'div',undefined,'otm-cages');
  choices.setAttribute('aria-label','价格笼子');
  const footer=element(section(),'div',undefined,'sr-row');
  const apply=button(footer,'确定并上图',()=>{
    if(owner!==page||apply.disabled)return;
    const symbols=[...selected].sort((a,b)=>a-b).map(index=>DerivedSeries.encode('otm',pairs[index].legs,raw.checked,overlay.checked));
    const applied=placeOtmCages([...targets],symbols,dates().range);
    if(applied){targets.clear();applied.forEach(chart=>targets.add(chart))}
    remember();menu.close();
  });
  button(footer,'取消',()=>menu.close());
  let options=[],pairs=[],request=0,metadataRequest=0,statsRequest=0,statsTimer,year=0;
  let manualEnd=draft.manualEnd??Boolean(draft.to),manualPrice=draft.manualPrice??Boolean(draft.price);
  let lastMonth=draft.month||'';
  const selected=new Set();
  const limit=auto?8:1;
  month.disabled=from.disabled=to.disabled=price.disabled=factor.disabled=apply.disabled=true;
  search.onkeydown=event=>{if(event.key==='Enter'){event.preventDefault();load()}};
  search.oninput=()=>{
    request++;options=[];month.replaceChildren();month.disabled=true;
    feedback.textContent='';changeMonth();
  };
  month.onchange=changeMonth;
  price.oninput=()=>{manualPrice=true;draw();remember()};
  factor.oninput=()=>{draw();remember()};
  raw.onchange=overlay.onchange=remember;
  from.oninput=()=>{updateSelection();queueStats();remember()};
  to.oninput=()=>{manualEnd=true;from.oninput()};
  function remember(){
    if(owner!==page)return;
    owner.otmBatch={search:search.value,month:month.value,from:from.value,to:to.value,price:price.value,
      factor:factor.value,raw:raw.checked,overlay:overlay.checked,manualEnd,manualPrice,
      legs:[...selected].map(i=>pairs[i].legs.join('~')),slots:[...targets].map(chart=>panels.indexOf(chart))};
    persist();
  }
  function dates(){
    if(!from.value.trim()&&(!to.value.trim()||!manualEnd))return {};
    const start=cageDate(from.value,year),end=cageDate(to.value,year);
    if(!start||!end)return {error:'请填写有效的起止日期，例如 11.12 和 11.24'};
    if(start>end)return {error:'结束日期不能早于起始日期'};
    return {range:{from:start,to:end}};
  }
  function queueStats(){
    clearTimeout(statsTimer);
    const token=++statsRequest;
    const {range,error}=dates(),symbol=month.value;
    stats.textContent=symbol?(error||(!range?'日期可留空。输入起止日期后显示区间统计。':'正在读取区间行情…')):'';
    if(!symbol||!range)return;
    statsTimer=setTimeout(async()=>{
      try{
        const entry=await fetchDatedSeries(symbol,300,range);
        if(!menu.open||!stats.isConnected||token!==statsRequest)return;
        const result=cageRangeStats(entry);
        stats.textContent=result.text;
        if(!manualPrice&&result.midpoint>0&&price.valueAsNumber!==result.midpoint){
          price.value=String(result.midpoint);draw();remember();
        }
      }catch(error){
        if(menu.open&&stats.isConnected&&token===statsRequest)stats.textContent='区间统计获取失败：'+error.message;
      }
    },300);
  }
  async function changeMonth(restoredLegs){
    const token=++metadataRequest,symbol=month.value;
    if(symbol&&symbol!==lastMonth){
      if(!manualEnd)to.value='';
      if(!manualPrice)price.value='';
      lastMonth=symbol;
    }
    year=cageContractYear(symbol);
    from.disabled=to.disabled=!symbol;
    const option=options.find(row=>row.underlying===symbol&&row.expired);
    const updateHint=date=>{expiry.textContent=symbol?'默认年份 '+year+(option?' · 期权已到期'+(date?' · 到期日 '+date:''):''):''};
    updateHint();
    draw(Array.isArray(restoredLegs)?restoredLegs:undefined);
    queueStats();
    remember();
    if(!symbol)return;
    const sample=option||options.find(row=>row.underlying===symbol);
    if(!sample||(!option&&!/\D\d{3}$/.test(symbol)))return;
    try{
      const response=await fetch('/api/option-expiry?'+new URLSearchParams({symbol:sample.symbol}),{signal:AbortSignal.timeout(35000)});
      const result=await response.json();
      if(!menu.open||!expiry.isConnected||token!==metadataRequest)return;
      const oldYear=year;
      if(result.delivery_year)year=result.delivery_year;
      let autoEndChanged=false;
      if(option&&result.expiry&&!manualEnd&&to.value!==result.expiry){
        to.value=result.expiry;autoEndChanged=true;
      }
      if(year!==oldYear||autoEndChanged){updateSelection();queueStats();remember()}
      updateHint(result.expiry);
      if(option&&!result.expiry)expiry.textContent+=' · 到期日暂不可用';
    }catch{
      if(option&&menu.open&&expiry.isConnected&&token===metadataRequest)expiry.textContent+=' · 到期日暂不可用';
    }
  }
  function updateSelection(){
    choices.querySelectorAll('button').forEach((control,i)=>{
      const active=selected.has(i);
      control.classList.toggle('active',active);control.setAttribute('aria-pressed',String(active));
    });
    apply.disabled=!selected.size||Boolean(dates().error);
    apply.textContent=selected.size>1?'确定并上图 · '+selected.size+' 张':'确定并上图';
  }
  function bindCageButton(control,choose){
    control.onclick=event=>{
      if(!event.ctrlKey||!event.detail)choose(event);
    };
    control.onpointerdown=event=>{
      if(event.button===0&&event.ctrlKey){event.preventDefault();choose(event)}
    };
    control.oncontextmenu=event=>{if(event.ctrlKey)event.preventDefault()};
  }
  function renderChoices(){
    choices.replaceChildren();
    if(pairs.length)feedback.textContent=limit>1?'按住 Ctrl / ⌘ 可多选，最多 '+limit+' 个价格笼子':'选择一个价格笼子';
    pairs.forEach(({label},i)=>bindCageButton(button(choices,label),event=>{
      if(limit>1&&(event.ctrlKey||event.metaKey)){
        if(!selected.delete(i)&&selected.size<limit)selected.add(i);
      }else{selected.clear();selected.add(i)}
      updateSelection();remember();
    }));
    updateSelection();
  }
  function draw(restoredLegs){
    pairs=[];selected.clear();gridInfo.textContent='';
    price.disabled=!month.value;
    factor.disabled=true;renderChoices();
    if(!month.value)return;
    const chain=options.filter(row=>row.underlying===month.value);
    if(!chain.length){feedback.textContent='该合约没有可用期权档位';return}
    const value=price.valueAsNumber;
    if(!Number.isFinite(value)||value<=0){feedback.textContent='请输入大于 0 的参考价';return}
    const {step,left}=cageStrikeGrid(chain,value);
    if(!(step>0)){feedback.textContent='挂牌档位不足，无法计算档距';return}
    factor.disabled=false;
    const match=factor.value.trim().match(/^(\d+)\s*[x×]?$/i);
    const multiple=Number(match?.[1]),spacing=step*multiple;
    const valid=Number.isSafeInteger(multiple)&&multiple>0&&Number.isFinite(spacing);
    gridInfo.textContent='挂牌档距 '+step+(valid?' · 选档间距 '+Number(spacing.toFixed(8)):'');
    if(!valid){feedback.textContent='请输入有效的正整数档距倍率';return}
    const offset=left-Math.floor((left+step*1e-8)/step)*step;
    const grid=multiple===1?chain:chain.filter(row=>{
      const index=(row.strike-offset)/spacing;
      return Math.abs(index-Math.round(index))<1e-8;
    });
    const puts=grid.filter(row=>row.option_type==='P'&&row.strike<=value).sort((a,b)=>b.strike-a.strike);
    const calls=grid.filter(row=>row.option_type==='C'&&row.strike>value).sort((a,b)=>a.strike-b.strike);
    for(let i=0;i<Math.min(puts.length,calls.length);i++){
      const put=puts[i],call=calls[i];
      pairs.push({legs:[put.symbol,call.symbol],label:(i+1)+'x · P'+put.strike+' + C'+call.strike});
    }
    if(pairs.length){
      if(restoredLegs)for(const [i,pair] of pairs.entries()){
        if(restoredLegs.includes(pair.legs.join('~'))&&selected.size<limit)selected.add(i);
      }
      if(!selected.size)selected.add(0);
    }else feedback.textContent='参考价两侧没有符合所选间距的 P 和 C';
    renderChoices();
  }
  async function load(restore){
    const query=search.value.trim();if(!query){feedback.textContent='请输入品种或合约';return}
    const token=++request;
    const savedMonth=restore?draft.month:month.value;
    const savedLegs=restore?draft.legs:[...selected].map(i=>pairs[i].legs.join('~'));
    month.replaceChildren();month.disabled=true;draw();feedback.textContent='正在读取合约目录…';
    try{
      const response=await fetch('/api/contracts?'+new URLSearchParams({q:query,batch_otm:'1'}),{signal:AbortSignal.timeout(40000)});
      const result=await response.json();
      if(!result.ok)throw Error(result.error||'合约目录读取失败');
      if(owner!==page||!feedback.isConnected||!menu.open||token!==request)return;
      options=result.options;
      month.add(new Option('请选择合约',''));
      for(const item of result.months){
        month.add(new Option(item.symbol.split('.')[1]+(item.expired?'（已到期）':''),item.symbol));
      }
      month.disabled=!result.months.length;
      if(result.months.some(item=>item.symbol===savedMonth))month.value=savedMonth;
      else if(result.months.length===1)month.value=result.months[0].symbol;
      feedback.textContent=result.months.length?'请选择合约':'没有匹配的合约';
      changeMonth(savedLegs);
    }catch(error){if(menu.open&&feedback.isConnected&&token===request)feedback.textContent='搜索失败：'+error.message}
  }
  if(search.value.trim())load(true);
}
function expandedOtmCages(base,chains){
  if(base?.options.length!==2)return [];
  const put=base.options.find(option=>option.side==='P');
  const call=base.options.find(option=>option.side==='C');
  if(!put||!call||put.underlying!==call.underlying||put.strike>=call.strike)return [];
  const mid=(put.strike+call.strike)/2,half=(call.strike-put.strike)/2;
  return Array.from({length:8},(_,i)=>{
    const factor=i+1;
    const strikes=base.options.map(option=>Number((mid+(option.side==='P'?-1:1)*half*factor).toPrecision(12)));
    const legs=factor===1?base.legs:base.options.map((option,j)=>chains[j].find(row=>
      row.underlying===option.underlying&&row.option_type===option.side&&Number(row.strike)===strikes[j]
    )?.symbol);
    return {factor,label:factor+'× · '+base.options.map((option,j)=>option.side+strikes[j]).join(' + '),
      symbol:legs.every(Boolean)?DerivedSeries.encode('otm',legs,base.ignoreIntrinsic,base.overlay):null};
  });
}
async function configureDerived(p,scope,addition){
  const owner=page,kind=addition?.kind||chartMode(p);
  const selectedTargets=selectedCharts().includes(p)?selectedCharts().filter(chart=>chartMode(chart)===kind):[p];
  const targets=scope==='single'?[p]:scope==='batch'&&selectedTargets.length<2?
    visiblePanels().filter(chart=>chartMode(chart)===kind):selectedTargets;
  if(!['otm','spread'].includes(kind))return;
  const base=DerivedSeries.parse(p.symbol),previous=addition?null:base,slotIndex=panels.indexOf(p);
  openMenu(addition?'新增 '+(kind==='otm'?'虚值':'价差')+' 图层':(targets.length>1?'所选 '+targets.length+' 图':slotIndex?'附图 '+slotIndex:'主图')+' · '+(kind==='otm'?'虚值组合配置':'价差配置'));
  menu.classList.add('derived-desk');menu.addEventListener('close',()=>menu.classList.remove('derived-desk'),{once:true});
  const explanation=section(kind==='otm'?'时间价值 = 期权价格 − 内在价值。C 内在价值 = max(期货价 − 行权价, 0)；P 内在价值 = max(行权价 − 期货价, 0)。两腿时间价值相加，单位为价格点。':'价差 = 第一份期货价格 − 第二份期货价格，保留正负号。');
  explanation.className='sr-formula';
  const feedback=section('读取可选合约…');feedback.setAttribute('role','status');
  const dateFields=configurationDates(section(),addition?null:p.config.otmDates,()=>update());
  const form=section(),formula=section(),footer=section();form.className='sr-legs';footer.className='sr-derived-footer';
  const savedCage=!addition&&scope==='single'&&kind==='otm'&&p.config.cageSelection?.symbol===p.symbol?p.config.cageSelection:null;
  const selected=savedCage?[...savedCage.legs]:previous?[...previous.legs,''].slice(0,2):['',''];
  const cages=kind==='otm'&&scope==='single'&&!addition?element(menu,'section',undefined,'sr-cage-multipliers'):null;
  if(cages)menu.insertBefore(cages,formula);
  const chains=[[],[]],factors=new Set();
  let cageBase=selected.join('|'),cageChoices=[];
  if(savedCage)factors.add(savedCage.factor);
  function renderCages(symbol){
    if(!cages)return;
    const signature=selected.join('|');
    if(signature!==cageBase){factors.clear();cageBase=signature}
    cageChoices=expandedOtmCages(symbol&&DerivedSeries.parse(symbol),chains);
    cages.hidden=!cageChoices.length;cages.replaceChildren();
    if(!cageChoices.length){factors.clear();return}
    element(cages,'strong','按当前笼子扩大');
    const row=element(cages,'div',undefined,'sr-cage-options');
    for(const cage of cageChoices){
      const label=element(row,'label'),check=element(label,'input');
      check.type='checkbox';check.disabled=!cage.symbol;
      if(!cage.symbol&&chains.every(chain=>chain.length))factors.delete(cage.factor);
      check.checked=factors.has(cage.factor);
      element(label,'span',cage.label+(cage.symbol?'':' · 未挂牌'));
      check.onchange=()=>{
        if(check.checked)factors.add(cage.factor);else factors.delete(cage.factor);
        updateCageButtons();
      };
    }
  }
  function updateCageButtons(){
    if(factors.size&&cageChoices.some(cage=>factors.has(cage.factor)&&!cage.symbol))apply.disabled=true;
    apply.textContent=factors.size>1?'确定并上 '+factors.size+' 图':'确定并上图';
    preview.title=factors.size?'预览当前手选的基准笼子':'';
  }
  let ignoreIntrinsic=!!previous?.ignoreIntrinsic,overlay=!!previous?.overlay;
  if(kind==='otm'){
    const row=section();row.className='sr-derived-options';
    const label=element(row,'label'),check=element(label,'input');check.type='checkbox';check.checked=ignoreIntrinsic;
    label.append(' 包含实值（不扣除内在价值，显示期权价格之和）');check.onchange=()=>{ignoreIntrinsic=check.checked;update()};
    const overlayLabel=element(row,'label'),overlayCheck=element(overlayLabel,'input');
    overlayCheck.type='checkbox';overlayCheck.checked=overlay;
    overlayLabel.append(' 重叠显示 P、C 和虚值合计');
    overlayLabel.title='同时选择一份看跌期权和一份看涨期权时显示三条线';
    overlayCheck.onchange=()=>{overlay=overlayCheck.checked;update()};
    menu.insertBefore(row,form);
  }
  let version=0;
  const alive=()=>owner===page&&!p.dead&&menu.open&&feedback.isConnected&&(addition||targets.every(chart=>!chart.dead&&chartMode(chart)===kind));
  const valid=()=>{try{return DerivedSeries.encode(kind,kind==='otm'?selected.filter(Boolean):selected,ignoreIntrinsic,overlay)}catch{return null}};
  function update(){
    version++;const symbol=valid();
    dateFields.show(selected);
    const dates=dateFields.read();
    apply.disabled=!symbol||!!dates.error;preview.disabled=apply.disabled;
    renderCages(symbol);if(cages)updateCageButtons();
    if(!symbol){formula.textContent='请选择一份或两份不同期权；支持 P+C、P+P、C+C。';if(kind==='spread')formula.textContent='分别选择两份不同的期货合约。';return}
    formula.textContent=DerivedSeries.label(symbol)+'；历史按'+supportPeriodLabels[periodOf(p)]+'收盘价计算。'+(overlay&&!DerivedSeries.parse(symbol).overlay?' 同时选择一份 P 和一份 C 即可重叠显示。':'');
    feedback.textContent='配置有效，可以预览计算或确定上图。';
  }
  const preview=button(footer,'预览计算',async()=>{
    const symbol=valid(),dates=dateFields.read();if(!symbol||dates.error)return;
    const token=++version;preview.disabled=true;feedback.textContent='读取行情并计算…';
    try{
      const entry=await readSeries(symbol,periodOf(p),Number(p.el.querySelector('.days').value)||3,()=>alive()&&token===version,dates.range,undefined,page?.archiveId?page:null);
      if(!alive()||token!==version)return;
      const quote=entry.quote,last=entry.bars.at(-1);
      feedback.textContent=(quote.last_price!=null?'当前值 '+Number(quote.last_price.toFixed(5))+' · '+quote.datetime:entry.note)+'；对齐历史 '+entry.bars.length+' 个点'+(last?'；最近历史值 '+Number(last.close.toFixed(5)):'');
    }catch(e){if(alive()&&token===version)feedback.textContent='预览暂不可用：'+e.message}
    finally{if(alive()&&token===version)preview.disabled=false}
  });
  const apply=button(footer,addition?'确定添加':'确定并上图',()=>{
    const symbol=valid(),dates=dateFields.read();if(!symbol||!alive()||dates.error)return;
    if(addition)addition.apply(symbol,dates.range);
    else if(factors.size){
      const chosen=cageChoices.filter(cage=>cage.symbol&&factors.has(cage.factor));
      if(!chosen.length)return;
      const charts=placeOtmCages(targets,chosen.map(cage=>cage.symbol),dates.range||null);
      charts.forEach((chart,i)=>{
        chart.config.cageSelection={legs:[...selected],factor:chosen[i].factor,symbol:chosen[i].symbol};
      });
      savePage();
    }else{targets.forEach(chart=>{delete chart.config.cageSelection;assignSymbol(chart,symbol,dates.range||null)});savePage();tabs();renderInspector()}
    menu.close();
  });
  button(footer,'取消',()=>menu.close());update();
  async function catalog(query){
    const result=await(await fetch('/api/contracts?q='+encodeURIComponent(query),{signal:AbortSignal.timeout(15000)})).json();
    if(!result.ok)throw Error(result.error||'合约目录读取失败');
    return [...new Map([...result.contracts,...(result.historical_options||[]),...(result.matched_contract?[result.matched_contract]:[])].map(row=>[row.symbol,row])).values()];
  }
  try{
    const query=base?.options?.[0]?.underlying||base?.sources[0]||p.config.product||owner.product||p.symbol;
    const rows=query?await catalog(query):[];if(!alive())return;
    let mainContracts=[];
    if(kind==='spread'){
      try{
        const response=await fetch('/api/main-contracts',{signal:AbortSignal.timeout(15000)});
        const result=await response.json();
        if(result.ok)mainContracts=result.contracts||[];
      }catch{}
      if(!alive())return;
    }
    for(let i=0;i<2;i++){
      const leg=element(form,'div',undefined,'sr-leg');element(leg,'h4',i?'第二份合约':'第一份合约');
      const searchRow=element(leg,'div',undefined,'sr-row'),input=element(searchRow,'input');
      input.placeholder=kind==='otm'?'搜索 P10000 / C10000 / 完整合约':'搜索品种、月份或合约，如 ag / ag2701';
      input.setAttribute('aria-label','第'+(i+1)+'腿搜索');
      let items=[],quotes={},request=0,month='',resolvedQuery='';
      const info=element(leg,'small'),optionsBox=element(leg,'div');
      const choice=select(optionsBox,[['','请选择合约']],selected[i],v=>{selected[i]=v;update()});
      choice.setAttribute('aria-label','第'+(i+1)+'腿'+(kind==='otm'?'期权':'期货'));choice.size=6;
      const selectedNote=element(leg,'small');
      function draw(){
        const query=input.value.replace(/[\s-]/g,'').toLowerCase();
        let matched=rankByVolume(items,quotes).filter(r=>!query||r.symbol.replace(/-/g,'').toLowerCase().includes(query)||(r.option_type+String(r.strike)).toLowerCase().includes(query));
        if(kind==='spread'&&resolvedQuery===query&&!matched.length)matched=rankByVolume(items,quotes);
        choice.replaceChildren(new Option(matched.length?'请选择合约':'没有匹配合约',''));
        for(const r of matched){
          const q=quotes[r.symbol],volume=q?.volume;
          choice.add(new Option((kind==='otm'?r.option_type+' '+r.strike+' · ':'')+r.symbol+' · '+(q?.volumeDay?q.volumeDay+' 日线量 ':'成交量 ')+(volume==null?'—':volume.toLocaleString()),r.symbol));
        }
        choice.value=matched.some(r=>r.symbol===selected[i])?selected[i]:'';
        selectedNote.textContent='已选：'+(selected[i]||'未选择')+' · 按成交量从高到低';
      }
      choice.onchange=()=>{selected[i]=choice.value;update();draw()};
      input.oninput=draw;
      async function loadVolumes(source,token){
        info.textContent='正在读取成交量…';
        try{
          const params=new URLSearchParams({underlying:source,...(kind==='spread'?{nearby:'1'}:{})});
          let result=await fetchMonthQuotes(params);
          if(!alive()||token!==request)return;
          if(!result.ok)throw Error(result.error);
          quotes=result.quotes;draw();
          if(items.some(r=>quotes[r.symbol]?.volume==null)){
            params.set('rank','1');result=await fetchMonthQuotes(params);
            if(!alive()||token!==request)return;
            if(!result.ok)throw Error(result.error);
            quotes={...quotes,...result.quotes};draw();
          }
          info.textContent='成交量已更新 · 无成交量的合约排在末尾，仍可搜索选择';
        }catch(e){if(alive()&&token===request)info.textContent='成交量暂不可用：'+e.message+'；仍可搜索选择'}
      }
      if(kind==='otm'){
        let options=rows.filter(r=>r.kind==='option');
        const monthSelect=select(searchRow,[],'',v=>{month=v;selected[i]='';loadMonth();update()});
        monthSelect.setAttribute('aria-label','第'+(i+1)+'腿标的期货');
        function setMonths(preferred){
          const months=[...new Set(options.map(r=>r.underlying))].sort();
          month=months.includes(preferred)?preferred:months[0]||'';
          monthSelect.replaceChildren(...months.map(value=>new Option(value,value)));
          monthSelect.value=month;
          loadMonth();
        }
        function loadMonth(){
          items=options.filter(r=>r.underlying===month);chains[i]=items;quotes={};draw();
          update();
          if(month&&items.some(row=>!row.expired))loadVolumes(month,++request);
          else info.textContent=month?'已到期 · 历史合约':'搜索品种、月份或完整期权代码';
        }
        async function searchOption(){
          const text=input.value.trim();
          if(!text||/^[PC]\d+(?:\.\d+)?$/i.test(text)){draw();return}
          const token=++request;
          try{
            const found=(await catalog(text)).filter(row=>row.kind==='option');
            if(!alive()||token!==request)return;
            options=found;
            const code=text.split('.').at(-1).match(/^[A-Za-z]+\d{3,4}/)?.[0]?.toLowerCase();
            const match=found.find(row=>row.underlying.split('.')[1].toLowerCase()===code);
            if(match&&text.toLowerCase()===code)input.value='';
            setMonths(match?.underlying);
          }catch(error){if(alive()&&token===request)info.textContent=error.message}
        }
        button(searchRow,'搜索',searchOption);input.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();searchOption()}};
        setMonths(options.find(r=>r.symbol===selected[i])?.underlying||owner.product);
      }else{
        const initialProduct=previous?.legs?.[i]||query;
        const initialCode=((initialProduct||'').split('.').pop().match(/^[A-Za-z]+/)||[''])[0].toLowerCase();
        const products=mainContracts.map(item=>[item.symbol,`${item.name||item.code} · ${item.code}`]);
        if(products.length){
          const initial=mainContracts.find(item=>item.code.toLowerCase()===initialCode)?.symbol||products[0][0];
          const productSelect=select(searchRow,products,initial,async value=>{
            const token=++request;info.textContent='正在读取品种合约…';
            try{
              const found=await catalog(value);
              if(!alive()||token!==request)return;
              items=found.filter(row=>row.kind==='future');quotes={};resolvedQuery='';input.value='';
              selected[i]='';draw();update();
              if(items.length)loadVolumes(items[0].symbol,token);else info.textContent='该品种没有可选期货';
            }catch(error){if(alive()&&token===request)info.textContent=error.message}
          });
          productSelect.setAttribute('aria-label','第'+(i+1)+'腿品种');
        }
        items=rows.filter(r=>r.kind==='future');draw();
        if(previous?.legs?.[i] && !items.some(row=>row.symbol===previous.legs[i])){
          const token=++request;
          try{const found=await catalog(previous.legs[i]);if(alive()&&token===request){items=found.filter(row=>row.kind==='future');draw();if(items.length)loadVolumes(items[0].symbol,token)}}catch{}
        }else if(items.length)loadVolumes(items[0].symbol,++request);
        async function searchLeg(){
          const token=++request;info.textContent='查找期货合约…';
          try{
            const found=await catalog(input.value.trim()||owner.product);
            if(!alive()||token!==request)return;
            items=found.filter(r=>r.kind==='future');resolvedQuery=input.value.replace(/[\s-]/g,'').toLowerCase();quotes={};draw();
            if(items.length)loadVolumes(items[0].symbol,token);else info.textContent='没有可选期货';
          }catch(e){if(alive()&&token===request)info.textContent=e.message}
        }
        button(searchRow,'搜索',searchLeg);input.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();searchLeg()}};
      }
    }
    update();if(!valid())feedback.textContent=(kind==='otm'?'选择一份或两份期权':'选择两份合约')+'后，应用到 '+targets.length+' 张图。';
  }catch(e){if(alive())feedback.textContent=e.message}
}

function chartMode(p){
  if(page?.mode==='mix')return p.config?.mode||DerivedSeries.parse(p.symbol)?.mode||'kline';
  return page?.mode||'kline';
}
function selectedCharts(){return panels.filter((p,i)=>!p.el.hidden&&selectedSlots.has(i))}
function pageLabel(item,symbol){
  const source=symbol||item.charts?.[0]?.symbol||item.product||'';
  const match=source.match(/(?:^|[:~])[A-Z]+\.([A-Za-z]+)/);
  const product=match?.[1]?.toLowerCase()||item.product?.match(/\.([A-Za-z]+)/)?.[1]?.toLowerCase()||'';
  return ({kline:'K线',otm:'虚值',spread:'价差',mix:'mix'}[item.mode||'kline'])+product;
}
function changeSelectedMode(next){
  if(page.mode!=='mix')return;
  savePage();
  for(const p of selectedCharts()){
    const current=chartMode(p);if(current===next)continue;
    const symbols=p.config.modeSymbols??={};symbols[current]=p.symbol;
    p.config.product ||= DerivedSeries.parse(p.symbol)?.options?.[0]?.underlying||p.symbol.match(/^[A-Z]+\.[A-Za-z]+\d{3,4}/)?.[0]||page.product;
    p.config.mode=next;
    assignSymbol(p,symbols[next]||(next==='kline'?p.config.product||'':''));mark(p);
  }
  savePage();tabs();renderInspector();
}

// Lg 内嵌工作台按需启用趋势扫描面板。
if(new URLSearchParams(location.search).has('lg')||window.STRUCTURE_STANDALONE_TREND&&!archiveViewer){
  document.body.classList.add('lg-embedded');
  const box=document.createElement('section');box.className='lg-trends';
  box.innerHTML='<button type="button" class="lg-scan-toggle" aria-expanded="false"><span class="lg-scan-arrow">▸</span> 全市场趋势扫描</button><div class="lg-scan-content" hidden><form><label><input type="checkbox" class="scan-enabled" checked disabled>启用扫描</label><label>周期（分钟）<input name="minutes" type="number" value="5"></label><label>观察根数<input name="bars" type="number" value="6"></label><label>涨跌幅 %<input name="percent" type="number" step="any" value="2"></label><label>连续根数<input name="streak" type="number" value="3"></label><select name="mode"><option value="all">全部满足</option><option value="any">任一满足</option></select><button>保存扫描规则</button><button type="button" class="lg-view">查看</button></form><p></p></div>';
  document.querySelector('.app-bar').after(box);
  const form=box.querySelector('form'),status=box.querySelector('p');
  const toggle=box.querySelector('.lg-scan-toggle'),content=box.querySelector('.lg-scan-content');
  toggle.onclick=()=>{const open=content.hidden;content.hidden=!open;toggle.setAttribute('aria-expanded',String(open));toggle.querySelector('.lg-scan-arrow').textContent=open?'▾':'▸'};
  let initialized=false;
  const enabled=form.querySelector('.scan-enabled');
  function scanControls(){for(const field of form.querySelectorAll('[name],button:not([type])'))field.disabled=!enabled.checked}
  enabled.onchange=async()=>{
    enabled.disabled=true;
    try{
      const response=await fetch('/api/trend',{method:'POST',body:new URLSearchParams({enabled:String(enabled.checked)})});
      if(!response.ok)throw Error(await response.text());
      scanControls();status.textContent=enabled.checked?'扫描已开启':'扫描已关闭';
    }catch(error){enabled.checked=!enabled.checked;status.textContent=error.message}
    finally{enabled.disabled=false}
  };
  form.onsubmit=async event=>{event.preventDefault();try{const response=await fetch('/api/trend',{method:'POST',body:new URLSearchParams(new FormData(form))});if(!response.ok)throw Error(await response.text());status.textContent='规则已保存';}catch(error){status.textContent=error.message}};
  box.querySelector('.lg-view').onclick=showTrendHistory;
  async function poll(){try{
    const response=await fetch('/api/trend');if(!response.ok)throw Error('趋势服务连接失败');const data=await response.json();
    if(!initialized){for(const [key,value] of Object.entries(data.rules))if(form.elements[key])form.elements[key].value=value;enabled.checked=data.rules.enabled!==false;enabled.disabled=false;scanControls();initialized=true;}
    status.textContent=data.status;status.title=data.status;
  }catch(error){status.textContent=error.message}finally{setTimeout(poll,2000)}}poll();

}

function openTrendRecords(records){
  const symbols=[...new Set(records.map(record=>record.symbol))];
  if(!symbols.length||symbols.length>8)return;
  const next=newConfig('趋势记录');next.manualName=true;model.pages.push(next);switchPage(next);
  applyEqualCharts(symbols);
  for(const chart of visiblePanels()){
    const matching=records.filter(record=>record.symbol===chart.symbol);
    chart.config.trendMarkers=matching.map(record=>({id:record.id,timestamp:record.timestamp,price:record.price??null}));
    const period=String((matching[0]?.minutes||5)*60), control=chart.el.querySelector('.period');
    if(![...control.options].some(option=>option.value===period))control.add(new Option(supportPeriodLabels[period]||period+'秒',period));
    setPeriod(chart,period);chart.schedule();
  }
  savePage();tabs();renderInspector();menu.close();
}

function lgLocateTrend(item){
  const timestamp=Number(item.timestamp || item.stamp);
  if(Number.isFinite(timestamp))openTrendRecords([{...item,id:item.id||item.symbol+timestamp,timestamp}]);
}

function showTrendHistory(){
  openMenu('全市场趋势 · 播报记录');
  menu.classList.add('lg-history');menu.addEventListener('close',()=>menu.classList.remove('lg-history'),{once:true});
  const controls=section(),date=element(controls,'input');date.type='date';
  const now=new Date();date.value=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(now);
  const category=select(controls,[['','全部品种']],'',render);
  const status=element(controls,'small'),list=section(),chosen=new Map();
  let records=[],version=0;
  const show=button(controls,'上图',()=>openTrendRecords([...chosen.values()]));
  function render(){
    list.replaceChildren();const target=category.value;
    const rows=target?records.filter(record=>(record.symbol.split('.').pop().match(/^[A-Za-z]+/)||[''])[0].toLowerCase()===target):records;
    status.textContent=`${rows.length} 条 · 已选 ${new Set([...chosen.values()].map(item=>item.symbol)).size} / 8 个合约 · Ctrl 多选，Enter 上图`;
    show.disabled=!chosen.size;
    for(const record of rows){
      const row=button(list,'',event=>{
        if(!event.ctrlKey&&!event.metaKey)chosen.clear();
        if(chosen.has(record.id))chosen.delete(record.id);
        else if(new Set([...chosen.values()].map(item=>item.symbol).concat(record.symbol)).size<=8)chosen.set(record.id,record);
        render();
      });
      const clock=new Date(record.timestamp*1000).toLocaleTimeString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false});
      const change=Number.isFinite(record.current_change)?`${record.current_change>=0?'+':''}${record.current_change.toFixed(2)}%`:'--';
      row.textContent=`${clock}　${record.symbol.split('.').pop()}　${record.direction}　提醒 ${record.change>=0?'+':''}${record.change.toFixed(2)}%　当前 ${change}`;
      row.title=record.quote_time?'最新报价时间 '+record.quote_time:'等待最新报价';row.classList.toggle('active',chosen.has(record.id));
    }
    if(!rows.length)element(list,'small','该日期暂无播报记录');
  }
  async function refresh(){
    const token=++version,requested=date.value;
    try{
      const response=await fetch('/api/trend/history?date='+encodeURIComponent(requested));const data=await response.json();
      if(!response.ok)throw Error(data.error||'记录读取失败');
      if(token!==version||!menu.open||date.value!==requested)return;
      records=data.records;const previous=category.value;
      const codes=[...new Set(records.map(record=>(record.symbol.split('.').pop().match(/^[A-Za-z]+/)||[''])[0].toLowerCase()))].sort();
      category.replaceChildren(new Option('全部品种',''),...codes.map(code=>new Option(code.toUpperCase(),code)));
      category.value=codes.includes(previous)?previous:'';render();
    }catch(error){if(token===version)status.textContent=error.message}
  }
  date.onchange=()=>{chosen.clear();refresh()};
  function keydown(event){if(event.key==='Enter'&&event.target!==date&&chosen.size){event.preventDefault();openTrendRecords([...chosen.values()])}}
  document.addEventListener('keydown',keydown);
  const timer=setInterval(()=>{if(menu.open&&date.isConnected)refresh()},3000);
  menu.addEventListener('close',()=>{clearInterval(timer);document.removeEventListener('keydown',keydown)},{once:true});
  refresh();
}

// 保留趋势页面后续播报位置，不改变已有图表的画线。
async function updateTrendMarkers(){
  try{
    const response=await fetch('/api/trend/history');
    if(!response.ok)return;
    const data=await response.json();let changed=false;
    for(const chart of panels){
      const markers=chart.config?.trendMarkers;
      if(!markers?.length)continue;
      const latest=Math.max(...markers.map(marker=>marker.timestamp));
      for(const record of data.records){
        const existing=markers.find(marker=>marker.id===record.id);
        if(existing && existing.price==null && typeof record.price==='number' && Number.isFinite(record.price)){
          existing.price=record.price;changed=true;
        }
        if(record.symbol===chart.symbol&&record.timestamp>latest&&!markers.some(marker=>marker.id===record.id)&&!(chart.config.trendMarkerDismissed||[]).includes(record.id)){
          markers.push({id:record.id,timestamp:record.timestamp,price:record.price??null});changed=true;
        }
      }
      if(changed)chart.schedule();
    }
    if(changed)savePage();
  }catch{}
}
if(new URLSearchParams(location.search).has('lg')||window.STRUCTURE_STANDALONE_TREND&&!archiveViewer)setInterval(updateTrendMarkers,5000);

// 浏览器独立运行时，趋势提醒沿用网页声音和可点击提示。
if(window.STRUCTURE_STANDALONE_TREND&&!archiveViewer){
  let trendSeen=null;
  async function pollStandaloneTrends(){
    try{
      const response=await fetch('/api/workspace-events');if(!response.ok)throw Error('趋势提醒不可用');
      const events=(await response.json()).events.filter(event=>event.mode==='trend');
      const keys=new Set(events.map(event=>event.id+'|'+event.stamp));
      if(trendSeen!==null){
        for(const event of [...events].reverse()){
          if(trendSeen.has(event.id+'|'+event.stamp))continue;
          playAlertSound();
          const msg=document.createElement('button');msg.className='event-toast';
          msg.textContent=event.symbol+' · '+event.direction+' '+event.change;
          msg.onclick=()=>{lgLocateTrend(event);msg.remove()};document.body.append(msg);
          setTimeout(()=>msg.remove(),12000);
        }
      }
      trendSeen=keys;
    }catch{}
    setTimeout(pollStandaloneTrends,1500);
  }
  pollStandaloneTrends();
}

// 页面较多时，通过两侧按钮和鼠标滚轮浏览标签。
{
  const bar=document.querySelector('.app-bar'),tabsBar=document.querySelector('#tabs');
  const previous=document.createElement('button'),next=document.createElement('button');
  previous.className=next.className='page-scroll';previous.textContent='‹';next.textContent='›';
  previous.title='向左查看页面';next.title='向右查看页面';
  bar.insertBefore(previous,tabsBar);bar.insertBefore(next,tabsBar.nextSibling);
  previous.onclick=()=>tabsBar.scrollBy({left:-220,behavior:'smooth'});
  next.onclick=()=>tabsBar.scrollBy({left:220,behavior:'smooth'});
  tabsBar.addEventListener('wheel',event=>{if(tabsBar.scrollWidth>tabsBar.clientWidth){event.preventDefault();tabsBar.scrollLeft+=event.deltaY||event.deltaX}},{passive:false});
}

window.setLgFontScale=function(scale){
  const value=Math.max(75,Math.min(130,Number(scale)||100));
  document.documentElement.style.setProperty('--lg-zoom',String(value/100));
  document.documentElement.style.zoom=String(value/100);
  localStorage.setItem('lg-font-scale',String(value));
  requestAnimationFrame(()=>panels.forEach(panel=>panel.schedule()));
};
if(new URLSearchParams(location.search).has('lg')||window.STRUCTURE_STANDALONE_TREND&&!archiveViewer){
  const initialScale=new URLSearchParams(location.search).get('font_scale')||localStorage.getItem('lg-font-scale')||100;
  window.setLgFontScale(initialScale);
}
if(!archiveViewer){
  const search=document.createElement('button');
  search.className='page-search-button';search.title='搜索页面';
  search.setAttribute('aria-label',search.title);search.onclick=openPageSearch;
  element(search,'span',undefined,'page-search-icon').setAttribute('aria-hidden','true');
  document.querySelector('#connection-status').before(search);
}
