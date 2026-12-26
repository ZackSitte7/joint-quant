// Display adapter for separately attributed indicator implementations.
const supportPeriodLabels={'0':'Tick','60':'1分','120':'2分','180':'3分','300':'5分','600':'10分','900':'15分','1800':'30分','3600':'1时','14400':'4时','86400':'日线'};
async function refreshOverlayPeriods(p,force=false){
  if(p.replay){await replayLoadSelected(p);return;}
  if(!p.symbol||p.dead||p.el.hidden||p.el.querySelector('.test-method').value==='off')return;
  const selected=[...p.el.querySelectorAll('.overlay-periods input[value]:checked')].map(x=>x.value).filter(x=>x!==p.el.querySelector('.period').value);
  const symbol=p.symbol,dates=p.config?.otmDates,status=p.el.querySelector('.overlay-status');
  p.overlayData ||= {};
  await Promise.all(selected.map(async period=>{
    const days=Number(p.el.querySelector('.days').value)||3;
    const key=seriesKey(symbol,period,days,dates);
    const id=dates?pageHistoryPrefix(page.id)+key:key;
    const ready=page?.archiveId?null:seriesCache.get(id);
    if(ready){p.overlayData[period]=ready;p.schedule();}
    if(ready&&(dates?!historyIncludesToday(dates):Date.now()-ready.at<15000))return;
    status.textContent='周期准备中';
    try{
      const entry=await readSeries(symbol,period,days,()=>!p.dead&&!p.el.hidden&&!p.replay&&p.symbol===symbol&&[...p.el.querySelectorAll('.overlay-periods input[value]:checked')].some(x=>x.value===period),dates);
      if(!p.dead&&p.symbol===symbol&&p.config?.otmDates===dates&&!p.replay){p.overlayData[period]=entry;p.schedule();}
    }catch(e){status.textContent=e.message;return;}
  }));
  if(p.symbol===symbol)status.textContent='';

}
function drawSupportTests(p,ctx,g){
  const method=p.el.querySelector('.test-method').value;if(method==='off')return;
  const period=p.el.querySelector('.period').value,series=p.el.querySelector('.current-period').checked?[[period,g.all]]:[];
  for(const input of p.el.querySelectorAll('.overlay-periods input[value]:checked')){
    const source=input.value;if(source===period){if(!series.some(([key])=>key===period))series.push([period,g.all]);continue;}
    const bars=p.replay?replayPrefix(p.replay,source):p.overlayData?.[source]?.bars;if(bars?.length)series.push([source,bars]);
  }
  p.dynamicHits=[];p.dynamicList=[];
  const price=g.all.at(-1)?.close, lines=[];
  for(const [source,bars] of series){
    let levels=[];
    if(method==='dynamic')levels=cachedDynamicLevels(bars);
    else if(method==='donchian20'){const window=bars.slice(-21,-1);if(window.length)levels=[{price:Math.max(...window.map(x=>x.high)),name:'上沿'},{price:Math.min(...window.map(x=>x.low)),name:'下沿'}]}
    for(const level of levels){const id=source+"@"+(level.anchor??level.price);p.dynamicList.push({...level,id,source,dynamic:true,symbol:p.symbol,a:{ts:0,price:level.price}});if(p.config?.ignored?.includes(p.symbol+"|"+id))continue;const y=g.yy(level.price);if(y>=g.top&&y<=g.top+g.ph)p.dynamicHits.push({y,source,anchor:level.anchor,price:level.price,id});if(y>=g.top&&y<=g.top+g.ph)lines.push({...level,id,source,y,side:level.price>=price?'resistance':'support'});}
  }
  // Merge only visually close lines on the same side; retain each original price in the label.
  lines.sort((a,b)=>a.y-b.y);
  const groups=[];
  for(const line of lines){let group=groups.at(-1);if(!group||group.side!==line.side||line.y-group.firstY>8){group={firstY:line.y,side:line.side,items:[]};groups.push(group)}group.items.push(line)}
  for(const group of groups){group.anchor=group.items.find(x=>x.source===period)||group.items[0];group.y=group.anchor.y;}
  groups.sort((a,b)=>a.y-b.y);
  // Move labels only, leaving actual prices and line positions unchanged.
  const spacing=14, maxY=g.top+g.ph-3;
  for(let i=0;i<groups.length;i++)groups[i].labelY=Math.max(g.top+11,groups[i].y-4,i?groups[i-1].labelY+spacing:0);
  if(groups.length&&groups.at(-1).labelY>maxY){groups.at(-1).labelY=maxY;for(let i=groups.length-2;i>=0;i--)groups[i].labelY=Math.min(groups[i].labelY,groups[i+1].labelY-spacing)}
  ctx.save();ctx.font='11px monospace';ctx.setLineDash([5,4]);ctx.textAlign='right';
  for(const group of groups){
    ctx.strokeStyle=typeof lineTriggered==='function'&&group.items.some(l=>lineTriggered(p,{...l,dynamic:true}))?'#d3362d':group.side==='resistance'?'#bb6256':'#358b6a';ctx.fillStyle=ctx.strokeStyle;
    const largest=Math.max(...group.items.map(x=>Number(x.source)));
    ctx.lineWidth=1.1+Math.min(1.2,Math.max(0,Math.log2(Math.max(60,largest)/60))*.16);
    if(group.items.some(l=>l.id===p.highlight))ctx.lineWidth+=2.5;
    ctx.beginPath();ctx.moveTo(g.left,group.y);ctx.lineTo(g.left+g.pw,group.y);ctx.stroke();
    const label=group.items.map(x=>`${supportPeriodLabels[x.source]||x.source} · ${x.name} ${x.price.toFixed(2)}`).join(' / ');
    ctx.fillText(label,g.left+g.pw-4,group.labelY);
  }
  ctx.restore();
}

const dynamicDisplayCache=new WeakMap();
function cachedDynamicLevels(bars){let levels=dynamicDisplayCache.get(bars);if(!levels){levels=dynamicSupportLevels(bars);dynamicDisplayCache.set(bars,levels)}return levels}

// Keyboard replay. One pinned owner; mouse focus/crosshair is deliberately independent.
const replaySpeeds=[1,5,10,100,200,500];
let replayOwner=null;
function replayEnd(bar,period){return bar.ts+Math.max(0,Number(period))}
function replayClosedCount(bars,period,cutoff){let lo=0,hi=bars.length;while(lo<hi){const mid=(lo+hi)>>1;if(replayEnd(bars[mid],period)<=cutoff)lo=mid+1;else hi=mid}return lo}
function replayPrefix(r,period){const data=r.data[period]||[],count=replayClosedCount(data,period,r.cutoff),old=r.prefix[period];if(old?.data===data&&old.count===count)return old.bars;const bars=data.slice(0,count);r.prefix[period]={data,count,bars};return bars}
function replayStatus(p){const r=p.replay;if(!r)return;const status=p.el.querySelector('.replay-status');const time=new Date(r.cutoff*1000).toLocaleString('zh-CN',{hour12:false});const phase=r.running?(r.held==='ArrowLeft'?'回退':'前进'):'暂停';const error=Object.entries(r.errors).map(([k,v])=>`${supportPeriodLabels[k]||k}：${v}`).join('；');const loading=r.pending.size?' · 周期数据读取中':'';status.hidden=false;status.textContent=`回放 ${phase} · ${replaySpeeds[r.speed]}× · 已知至 ${time} · ${r.index+1}/${r.timeline.length} · 1×=1根${supportPeriodLabels[r.basePeriod]||r.basePeriod}/秒${r.edge?' · '+r.edge:''}${loading}${error?' · '+error:''} · 松键暂停 / ↑↓倍速 / 空格退出`;}
function replayApply(p){const r=p.replay;if(!r)return;r.cutoff=replayEnd(r.timeline[r.index],r.basePeriod);const period=p.el.querySelector('.period').value,all=replayPrefix(r,period);p.allBars=all;const days=Number(p.el.querySelector('.days').value||365);p.bars=days===365?all:all.filter(b=>b.ts>=r.cutoff-days*86400);p.offset=clamp(p.offset,0,Math.max(0,p.bars.length-p.count));if(typeof mark==='function')mark(p);p.el.querySelector('.status').textContent=`历史预览 · ${p.symbol} · ${supportPeriodLabels[period]||period} · ${p.bars.length} 根 · 未来数据隐藏`;replayStatus(p);p.schedule()}
function replayStopHold(p){const r=p?.replay;if(!r)return;clearTimeout(r.holdTimer);clearInterval(r.playTimer);r.holdTimer=null;r.playTimer=null;r.held=null;r.running=false;r.fraction=0;replayStatus(p)}
function replayAdvance(p,steps){const r=p.replay;if(!r)return;const next=clamp(r.index+steps,0,r.timeline.length-1);r.edge='';if(next===r.index){r.edge=steps<0?'到达最早记录':'到达快照末尾';replayStopHold(p);return}r.index=next;replayApply(p);if(next===0||next===r.timeline.length-1){r.edge=next===0?'到达最早记录':'到达快照末尾';replayStopHold(p)}}
function replayBegin(p,time){if(!p?.symbol||!p.allBars?.length)return false;const period=p.el.querySelector('.period').value;const complete=replayClosedCount(p.allBars,period,Date.now()/1000);if(!complete)return false;const timeline=p.allBars.slice(0,complete);let index=0;while(index+1<timeline.length&&timeline[index+1].ts<=time)index++;if(time<timeline[0].ts)return false;if(replayOwner&&replayOwner!==p)replayExit(replayOwner);
 const v=viewInfo(p),data={[period]:timeline};for(const [key,value] of Object.entries(p.overlayData||{}))if(value.bars)data[key]=value.bars.slice();
 const saved={allBars:p.allBars,period,fit:p.fit,count:p.count,offset:p.offset,yScale:p.yScale,yShift:p.yShift,yBounds:p.yBounds,autoY:p.autoY,follow:p.follow};
 p.controller?.abort();p.request++;p.loading=false;clearTimeout(p.retry);p.overlayEpoch=(p.overlayEpoch||0)+1;
 p.replay={timeline,index,basePeriod:period,data,prefix:{},pending:new Set(),controllers:new Set(),errors:{},speed:0,held:null,running:false,fraction:0,saved};replayOwner=p;p.fit=false;p.count=v?.count||100;p.offset=0;p.autoY=true;p.yBounds=null;p.yScale=1;p.yShift=0;p.follow=false;updateButtons(p);
 const method=p.el.querySelector('.test-method');if(method.value==='off'){method.value='dynamic';method.hidden=false}
 replayApply(p);replayLoadSelected(p);return true;
}
async function replayLoadSelected(p){const r=p.replay;if(!r)return;const periods=[...new Set([p.el.querySelector('.period').value,...[...p.el.querySelectorAll('.overlay-periods input[value]:checked')].map(x=>x.value)])];await Promise.all(periods.map(async period=>{if(r.data[period]||r.pending.has(period))return;r.pending.add(period);delete r.errors[period];const controller=new AbortController();r.controllers.add(controller);const timeout=setTimeout(()=>controller.abort(),15000);replayStatus(p);try{const dates=p.config?.otmDates;const response=dates||(typeof DerivedSeries!=='undefined'&&DerivedSeries.parse(p.symbol))?{json:async()=>({ok:true,...await readSeries(p.symbol,period,Number(p.el.querySelector('.days').value)||3,()=>p.replay===r&&!controller.signal.aborted,dates)})}:await fetch('/api/bars?symbol='+encodeURIComponent(p.symbol)+'&period='+period+'&days='+encodeURIComponent(p.el.querySelector('.days').value||3),{signal:controller.signal}),result=await response.json();if(!result.ok)throw Error(result.error||'读取失败');if(p.replay!==r)return;r.data[period]=result.bars;replayApply(p)}catch(error){if(p.replay===r)r.errors[period]=error.name==='AbortError'?'读取超时':error.message}finally{clearTimeout(timeout);r.pending.delete(period);r.controllers.delete(controller);if(p.replay===r)replayStatus(p)}}))}
function replaySettingsChanged(p){if(!p.replay)return false;replayApply(p);replayLoadSelected(p);return true}
function replayExit(p,{refreshLive=true}={}){const r=p?.replay;if(!r)return;replayStopHold(p);r.controllers.forEach(c=>c.abort());p.replay=null;if(replayOwner===p)replayOwner=null;const period=p.el.querySelector('.period').value,saved=r.saved;for(const k of ['fit','count','offset','yScale','yShift','yBounds','autoY','follow'])p[k]=saved[k];p.allBars=period===saved.period?saved.allBars:[];p.bars=p.allBars.length?applyHistoryRange(p,p.allBars):[];p.overlayData={};p.overlayEpoch=(p.overlayEpoch||0)+1;p.el.querySelector('.replay-status').hidden=true;updateButtons(p);p.schedule();if(refreshLive)refresh(p)}
function replayHold(p,key){const r=p.replay;replayStopHold(p);r.held=key;const direction=key==='ArrowLeft'?-1:1;replayAdvance(p,direction);if(r.held!==key)return;r.holdTimer=setTimeout(()=>{if(p.replay!==r||r.held!==key)return;r.running=true;r.lastTick=performance.now();replayStatus(p);r.playTimer=setInterval(()=>{if(p.replay!==r||r.held!==key)return;const now=performance.now();r.fraction+=Math.min(.25,(now-r.lastTick)/1000)*replaySpeeds[r.speed];r.lastTick=now;const steps=Math.floor(r.fraction);if(steps){r.fraction-=steps;replayAdvance(p,direction*steps)}},33)},350)}
function replayEditable(target){return /INPUT|TEXTAREA|SELECT/.test(target?.tagName)||target?.isContentEditable}
function replayKeydown(e){if(e.ctrlKey||e.metaKey||e.altKey)return;const arrow=e.key==='ArrowLeft'||e.key==='ArrowRight',space=e.code==='Space'||e.key===' ';let p=replayOwner;if(space&&p&&!replayEditable(e.target)){e.preventDefault();e.stopImmediatePropagation();replayExit(p);return}if(replayEditable(e.target))return;if(p&&(e.key==='ArrowUp'||e.key==='ArrowDown')){e.preventDefault();e.stopImmediatePropagation();if(!e.repeat){p.replay.speed=clamp(p.replay.speed+(e.key==='ArrowUp'?1:-1),0,replaySpeeds.length-1);replayStatus(p)}return}if(!arrow)return;
 if(!p){p=crossOwner;if(!p||crossTime==null||p.el.hidden||!p.bars.length)return;e.preventDefault();e.stopImmediatePropagation();if(e.repeat||!replayBegin(p,crossTime))return}else{e.preventDefault();e.stopImmediatePropagation()}
 if(e.repeat)return;replayHold(p,e.key);
}
function replayKeyup(e){const p=replayOwner;if(p?.replay?.held===e.key){e.preventDefault();replayStopHold(p)}}
window.addEventListener('keydown',replayKeydown,true);window.addEventListener('keyup',replayKeyup,true);window.addEventListener('blur',()=>{if(replayOwner)replayStopHold(replayOwner)});document.addEventListener('visibilitychange',()=>{if(document.hidden&&replayOwner)replayStopHold(replayOwner)});
function drawReplayMarker(p,ctx,g){if(!p.replay||!p.bars.length)return;const index=g.view.findIndex(b=>b.ts===p.bars.at(-1).ts);if(index<0)return;const x=g.left+(index+.5)*g.pw/g.view.length;ctx.save();ctx.strokeStyle='#b0812d';ctx.lineWidth=1.5;ctx.setLineDash([2,3]);ctx.beginPath();ctx.moveTo(x,g.top);ctx.lineTo(x,g.top+g.ph);ctx.stroke();ctx.setLineDash([]);ctx.fillStyle='#987023';ctx.textAlign='right';ctx.font='11px monospace';ctx.fillText('回放',Math.min(g.left+g.pw-2,x-3),g.top+12);ctx.restore()}
