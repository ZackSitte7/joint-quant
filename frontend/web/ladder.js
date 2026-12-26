"use strict";
const $ = id => document.getElementById(id);
const symbols = Array.from({length:7},(_,i)=>"ag270"+(i+1));
const esc = s => String(s ?? "—").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
const number = n => n == null ? "—" : Number(n).toLocaleString("zh-CN",{maximumFractionDigits:2});
const statusName = {"0":"全成","1":"部成排队","2":"部成结束","3":"未成排队","4":"未成结束","5":"已撤","a":"柜台已收到",sent:"已送出",reject:"拒绝"};
const actionName = {buy_open:"买开",sell_open:"卖开",buy_close:"买平",sell_close:"卖平"};
const practiceMode=new URLSearchParams(location.search).get("practice")==="1";
const practice=practiceMode ? new PracticeMarket(symbols) : null;
function refreshPractice(){update(JSON.stringify(practice.snapshot()));}
let state = {books:{},account:{},journal:[]};
let mode = "auto";
let detail = "positions";
const busy = new Set(), pendingCells = new Map();
let failedCell;
function showFailure(cell){
  failedCell={...cell,until:Date.now()+1600};
  setTimeout(render,1610);
}
let pressed = false;
let selectedSymbol = null;
const cancelingRefs = new Set();
let following = true;
const views = new Map();
let scales = {};
try { scales = JSON.parse(localStorage.getItem("quant.ladder.scales") || "{}") || {}; } catch {}
let scaleSymbol = null;
let defaultScale=Number(scales.default)||100;
if(defaultScale<70||defaultScale>160)defaultScale=100;

function scaleFor(symbol) {
  const value=Number(scales[symbol]);
  return Number.isFinite(value) && value>=70 && value<=160 ? value : defaultScale;
}

function hideScale() {
  $("scale-menu").hidden=true;
  scaleSymbol=null;
}

function scaleText() {
  $("scale-title").textContent=scaleSymbol+" "+(specs[scaleSymbol]?.product||"沪银");
  const value=scaleFor(scaleSymbol);
  $("scale-value").textContent=value+"%";
  const menu=$("scale-menu");
  menu.querySelector('[data-scale="default"]').textContent=value===defaultScale?"已设为默认比例 "+value+"%":"设为默认比例 "+value+"%";
  menu.querySelector('[data-scale="reset"]').textContent="恢复默认 "+defaultScale+"%";
  $("scale-menu").querySelector('[data-scale="down"]').disabled=value<=70;
  $("scale-menu").querySelector('[data-scale="up"]').disabled=value>=160;
}

$("ladders").addEventListener("contextmenu", event => {
  const heading=event.target.closest(".instrument");
  if (!heading) return;
  event.preventDefault();
  scaleSymbol=heading.closest("[data-ladder]").dataset.ladder;
  const menu=$("scale-menu");
  menu.hidden=false;
  scaleText();
  menu.style.left=Math.max(4,Math.min(event.clientX,innerWidth-menu.offsetWidth-8))+"px";
  menu.style.top=Math.max(4,Math.min(event.clientY,innerHeight-menu.offsetHeight-8))+"px";
});

$("scale-menu").onclick=event=>{
  const control=event.target.closest("[data-scale]")?.dataset.scale;
  if (!control || !scaleSymbol) return;
  const value=scaleFor(scaleSymbol);
  if (control==="all") for (const symbol of symbols) scales[symbol]=value;
  else if (control==="default") scales.default=defaultScale=value;
  else if (control==="reset") delete scales[scaleSymbol];
  else scales[scaleSymbol]=Math.max(70,Math.min(160,value+(control==="up"?10:-10)));
  localStorage.setItem("quant.ladder.scales",JSON.stringify(scales));
  scaleText();
  render();
};

window.addEventListener("pointerdown",event=>{
  if (scaleSymbol && !event.target.closest("#scale-menu")) hideScale();
});
const inspected = new Map();
const clicks = new Map();
const observed = new Map();
const finished = new Set(["0","2","4","5","reject"]);
let soundCursor = null;
let audio;
const sounds = {working:"cashreg.wav",filled:"chimes.wav",canceled:"Cancellation.wav"};
const reportSpeed = 1.05;
const clips = {};
let voice, generation=0;
// Let only the most recently used trading tab sound the shared event stream.
const audioTab=crypto.randomUUID();
const ownerKey="quant.ladder.audioTab";
function ownsAudio(){
  try {return localStorage.getItem(ownerKey)===audioTab;}
  catch {return !document.hidden;}
}
const sources = Object.entries(sounds).map(([kind,name]) =>
  [kind, fetch("/web/sounds/"+name).then(r=>r.arrayBuffer()).catch(()=>null)]);
function prepareAudio(){
  if (audio || !window.AudioContext) return;
  audio = new AudioContext({latencyHint:"interactive"});
  for (const [kind,bytes] of sources)
    clips[kind]=bytes.then(data=>data && audio.decodeAudioData(data)).catch(()=>null);
}
function enableAudio(){
  try {if(!ownsAudio()) localStorage.setItem(ownerKey,audioTab);} catch {}
  prepareAudio();
  if(audio?.state==="suspended") audio.resume().catch(()=>{});
}
window.addEventListener("pointerdown",enableAudio,{passive:true});
window.addEventListener("keydown",enableAudio,{passive:true});
window.addEventListener("pointerover",prepareAudio,{once:true,passive:true});

async function playReport(kind){
  if(!audio || !clips[kind] || !ownsAudio()) return;
  const ticket=++generation, start=performance.now();
  const buffer=await clips[kind];
  if(!buffer || ticket!==generation || audio.state!=="running" ||
     !ownsAudio() || performance.now()-start>150) return;
  const now=audio.currentTime;
  if(voice && voice.end>now){
    const level=voice.gain.gain;
    if(level.cancelAndHoldAtTime) level.cancelAndHoldAtTime(now);
    else {
      const value=level.value;
      level.cancelScheduledValues(now);
      level.setValueAtTime(value,now);
    }
    level.linearRampToValueAtTime(0,now+.008);
    voice.node.stop(now+.009);
  }
  const node=audio.createBufferSource(), gain=audio.createGain();
  node.buffer=buffer;
  node.playbackRate.value=reportSpeed;
  gain.gain.value=.45;
  node.connect(gain).connect(audio.destination);
  node.start(now);
  voice={node,gain,end:now+buffer.duration/reportSpeed};
}

function handleEvents(events) {
  const latest=events.at(-1)?.id || 0;
  if (soundCursor===null || latest<soundCursor) {soundCursor=latest;return;}
  let audible;
  for (const event of events.filter(row=>row.id>soundCursor)) {
    const click = clicks.get(event.click_id);
    if (click !== undefined) observed.set(event.id,Math.round(performance.now()-click));
    if(event.silent) continue;
    // A single update may contain multiple fills or a working order
    // followed immediately by its fill. Keep all rows, sound the fill once.
    if(audible!=="filled") audible=event.kind;
    if (["filled","canceled"].includes(event.kind)) {
      const action=labelFor(event);
      $("message").textContent=`${event.symbol} ${action} ${event.fill_price??event.price} · ${event.kind==="filled"?"成交":"已撤"}${practice?" · 本地模拟":" · 服务端至回报 "+event.ms+" ms"}`;
    }
  }
  soundCursor=latest;
  if(audible) playReport(audible).catch(()=>{});
}

function labelFor(row) {
  return actionName[row.action]+(row.bucket==="today"?"今":row.bucket==="previous"?"昨":"");
}

function currentOrders() {
  const live=state.journal.filter(row=>!finished.has(row.status));
  const stale=(state.account.orders||[]).filter(r=>symbols.includes(r[0])&&!finished.has(r[4])
      && !state.journal.some(row=>row.ref===r[3] && row.symbol===r[0])).map(r=>({
        ref:r[3],symbol:r[0],status:r[4],side:r[5]==="0"?"buy":"sell",
        action:(r[5]==="0"?"buy":"sell")+(r[6]==="0"?"_open":"_close"),
        bucket:r[6]==="3"?"today":r[6]==="4"?"previous":null,
        price:Number(r[7]),remaining:Number(r[8])-Number(r[9]),external:true
      }));
  return live.concat(stale);
}


function viewFor(symbol, last) {
  if (!views.has(symbol)) views.set(symbol, {anchor:last, idleAt:0});
  const view = views.get(symbol);
  const now=Date.now();
  const active=following && now>=view.idleAt;
  view.trails=(view.trails||[]).filter(t=>active && now-t.at<1100);
  if (active && last && view.last && last!==view.last && view.anchor===view.last) {
    view.trails.unshift({from:view.last,to:last,at:now});
  }
  if (last) view.last=last;
  if (last && (!view.anchor || active)) view.anchor=last;
  return view;
}

function center(symbol) {
  if (symbol) {views.delete(symbol);inspected.delete(symbol);}
  else {views.clear();inspected.clear();}
  render();
}


const tickFor=s=>state.books[s]?.tick||specs[s]?.tick||1;
function snapPrice(s,p){
  const tick=tickFor(s);
  return +(Math.round(p/tick)*tick).toFixed(8);
}
// OpenCost covers
// the remaining position, including earlier days and partial closes.
function positionPrices(symbol){
  const result={};
  for(const side of ["buy","sell"]){
    const rows=(state.account.positions||[]).filter(r=>r.symbol===symbol &&
      r.direction===(side==="buy"?"2":"3") && r.position>0);
    if(!rows.length) continue;
    const lots=rows.reduce((n,r)=>n+r.position,0);
    if(rows.every(r=>r.open_cost>0)){
      result[side]=snapPrice(symbol,rows.reduce((n,r)=>n+r.open_cost,0)/((state.books[symbol]?.multiplier||specs[symbol]?.multiplier||15)*lots));
      continue;
    }
    // Legacy bridge: reconstruct today's remaining lots from numeric SHFE trade IDs.
    if(rows.some(r=>r.today!==r.position)) continue;
    const fills=(state.account.trades||[]).filter(r=>r[0]===symbol).sort((a,b)=>Number(a[1])-Number(b[1]));
    let qty=0, avg=0;
    for(const [,id,dir,offset,price,size] of fills){
      if(!/^\d+$/.test(id)){qty=-1;break;}
      const same=dir===(side==="buy"?"0":"1");
      if(same && offset==="0"){
        avg=(avg*qty+price*size)/(qty+Number(size));
        qty+=Number(size);
      }else if(!same && offset==="3"){
        qty-=Number(size);
        if(qty<0) break;
      }
    }
    if(qty===lots) result[side]=snapPrice(symbol,avg);
  }
  return result;
}

const ladderCache=new Map();
let ladderHeight=0;
function ladder(symbol,open){
  const b = state.books[symbol];
  const view = viewFor(symbol,b?.last||b?.anchor);
  // Pin the reference when entering manual mode or recentering there.
  if(following) view.reference=null;
  else if(view.reference==null && b?.last) view.reference=snapPrice(symbol,b.last);
  const paused = Date.now() < view.idleAt;
  const pnl=positionPnl(state.account.positions||[],symbol,b);
  const heading = `<div class="instrument" draggable="true" title="${esc(specs[symbol]?.product||'沪银')} ${symbol} · 拖动换位，右键设置大小"><strong>${symbol}</strong><em class="legPnl"></em><span>${esc(specs[symbol]?.product||"沪银")}</span></div>`;
  const label = b?.status==="not_listed" ? "天勤未列出在市合约" : b?.stamp?.slice(11,19) || "等待天勤行情";
  const bids = new Map(b?.bid || []), asks = new Map(b?.ask || []);
  const height = Math.max(180,ladderHeight-78);
  const scale=scaleFor(symbol)/100;
  const half=Math.max(4,Math.floor((height/(20*scale)-1)/2));
  const rowHeight=Math.floor(height*32/(2*half+1))/32;
  const list = view.anchor ? Array.from({length:2*half+1},(_,i)=>snapPrice(symbol,view.anchor+(half-i)*tickFor(symbol))).filter(p=>p>0) : [];
  const orders = open.filter(row=>row.symbol===symbol);
  const averages=positionPrices(symbol);
  const latest=b?.tape?.[0];
  const move=view.trails[0];
  const elapsed=move ? Date.now()-move.at : Infinity;
  const sliding=elapsed<260 && Math.abs(move.from-move.to)<=half*tickFor(symbol);
  const shift=sliding ? Math.max(-4,Math.min(4,(move.from-move.to)/tickFor(symbol))) : 0;
  const slide=sliding ? ` class="sliding" style="--offset:${shift*rowHeight}px;animation-delay:-${elapsed}ms"` : "";
  const bid=b?.bid?.[0]?.[0], ask=b?.ask?.[0]?.[0];
  const located = inspected.get(symbol);
  function mark(p) {
    const groups=new Map();
    for(const row of orders){
      if(row.price!==p || !(row.remaining>0)) continue;
      const kind=row.action.endsWith("_open")?"K":"P";
      const key=kind+row.side;
      if(!groups.has(key)) groups.set(key,{kind,side:row.side,size:0,details:[]});
      const group=groups.get(key);
      group.size+=Number(row.remaining);
      group.details.push(`${labelFor(row)} ${row.remaining}手 · 委托 ${row.ref}`);
    }
    return Array.from(groups.values(),g=>`<span class="order-chip ${g.side}" title="${esc(g.details.join(" / "))}">${g.kind}${g.size}</span>`).join("");
  }
  function level(p) {
    const trail=p!==b.last && view.trails.find(t=>p>=Math.min(t.from,t.to) && p<=Math.max(t.from,t.to));
    const ghost=trail ? ` ghost ${trail.to>trail.from?"up":"down"}` : "";
    const spread=p>bid && p<ask ? " spread" : "";
    const current=latest?.[0]===p;
    return `<tr class="${p===b.last?"last":""}${p===view.reference?" reference":""}${p===located?" located":""}">
      <td class="marks">${mark(p)}</td><td class="buy ${bids.has(p)?"volume":""}">${tradeButton("buy",p,bids.get(p))}</td><td class="price${spread}${ghost}" ${trail?`style="animation-delay:-${Date.now()-trail.at}ms"`:""}>${p}</td><td class="sell ${asks.has(p)?"volume":""}">${tradeButton("sell",p,asks.get(p))}</td><td class="now">${current?`<span class="latest ${latest[2]}" title="最新成交（手）">${latest[1]}</span>`:""}</td></tr>`;
  }
  function tradeButton(side, price, count) {
    const enabled = state.connected && b?.lower > 0 && b.upper > b.lower &&
      price >= b.lower && price <= b.upper;
    const matches=row=>row?.symbol===symbol && row.side===side && row.price===price;
    const order=orders.find(matches);
    const paint=matches(failedCell)&&Date.now()<failedCell.until?"failed":
      matches(pendingCells.get(symbol))||order?.status==="sent"||order?.status==="a"?"working":
      order?"resting":averages[side]===price?"position":"";
    return `<button class="cell ${paint}${averages[side]===price && paint!=="position"?" held":""}" data-side="${side}" data-symbol="${symbol}" data-price="${price}" ${enabled ? "" : "disabled"} aria-label="${side==="buy"?"买入":"卖出"} ${symbol} ${price}">${count??""}</button>`;
  }
  const frame=JSON.stringify([scale,following,paused,half,rowHeight,list.length]);
  const previous=ladderCache.get(symbol);
  const signature=JSON.stringify([frame,b?.last,view.anchor,view.reference,b?.bid,b?.ask,b?.lower,b?.upper,
    latest,view.trails,sliding,located,orders,averages,state.connected,pendingCells.get(symbol),
    failedCell?.symbol===symbol && Date.now()<failedCell.until ? failedCell : null]);
  if(previous && previous.label!==label){
    previous.node.querySelector("time").textContent=label;
    previous.label=label;
  }
  function showPnl(node){
    const tag=node.querySelector(".legPnl");
    tag.textContent=pnl.text==="—"?"":pnl.text;
    tag.style.color=pnl.tone==="gain"?"#c43330":pnl.tone==="loss"?"#00805a":"inherit";
    tag.title="浮盈亏（元） · 右键设置";
  }
  if(previous)showPnl(previous.node);
  if(previous?.signature===signature)return;
  const rows=list.map(level);
  const delta=previous ? Math.round((view.anchor-previous.anchor)/tickFor(symbol)) : 0;
  if(previous && previous.frame===frame && Math.abs(delta)<list.length){
    const {node,body}=previous;
    if(delta>0){
      for(let i=0;i<delta;i++)body.deleteRow(-1);
      body.insertAdjacentHTML("afterbegin",rows.slice(0,delta).join(""));
    }else if(delta<0){
      for(let i=0;i< -delta;i++)body.deleteRow(0);
      body.insertAdjacentHTML("beforeend",rows.slice(delta).join(""));
    }
    for(let i=Math.max(0,delta);i<rows.length+Math.min(0,delta);i++){
      if(previous.rows[i-delta]!==rows[i])body.rows[i].outerHTML=rows[i];
    }
    if(previous.last!==b?.last)node.querySelector(".sub b").textContent=b?.last||"—";
    if(previous.move!==move || !sliding){
      previous.animation?.cancel();
      body.classList.remove("sliding");
      if(sliding && !matchMedia("(prefers-reduced-motion: reduce)").matches)
        previous.animation=body.animate([{transform:`translateY(${shift*rowHeight}px)`},{transform:"translateY(0)"}],
          {duration:260,delay:-elapsed,easing:"cubic-bezier(.2,.65,.35,1)"});
    }
    Object.assign(previous,{rows,signature,anchor:view.anchor,last:b?.last,move});
    return;
  }
  const html=`<article class="ladder${symbol===selectedSymbol?" selected":""}" data-ladder="${symbol}" style="--ladder-scale:${scale};--row-height:${rowHeight}px">
    <div class="ladder-body"><div class="contract-line">${heading}<div class="sub"><span>${following?(paused?"跟随暂停":"跟随中"):"手动查看"}</span><b>${b?.last || "—"}</b></div><button class="remove" title="移除 ${symbol}" data-remove="${symbol}">×</button></div>
    <div class="grid-window"><table><thead><tr><th class="record">记录</th><th>买挂单<span class="unit">(手)</span></th><th>价格</th><th>卖挂单<span class="unit">(手)</span></th><th>当前<span class="unit">(手)</span></th></tr></thead><tbody${slide}>
    ${list.length ? rows.join("") : '<tr><td colspan="5" class="empty">暂无五档报价</td></tr>'}
    </tbody></table></div><footer><time>${esc(label)}</time><button type="button" data-center="${symbol}">当前价</button></footer></div></article>`;
  const root=$("ladders");
  if(previous){
    const slot=previous.node.dataset.slot;
    previous.node.outerHTML=html;
    if(slot!==undefined){
      const next=root.querySelector(`[data-ladder="${symbol}"]`);
      next.dataset.slot=slot;
      next.style.order=slot;
    }
  }
  else root.insertAdjacentHTML("beforeend",html);
  const node=root.querySelector(`[data-ladder="${symbol}"]`);
  showPnl(node);
  ladderCache.set(symbol,{node,body:node.querySelector("tbody"),frame,rows,label,signature,anchor:view.anchor,last:b?.last,move});

}

function timingLines(row) {
  if(practice)return "本地撮合 · 不发送至 SimNow";
  const ms=n=>n==null?"—":Math.max(0,Math.round(n))+" ms";
  const sent=row.sent_ms;
  const wait=row.snapshot_ms!=null ? "持仓快照 · "+ms(row.snapshot_ms)+" 前更新"
    : row.position_ms==null ? "排队及查仓 "+ms(row.check_ms)
    : "等待查询 "+ms(row.check_ms-row.position_ms-(row.joined_ms||0)-(row.queue_ms||0)-(row.replace_ms||0))+" · 查仓 "+ms(row.position_ms);
  const first=row.first_ms==null?"":`<br>送出至首次状态（${esc(row.first_status)}） ${ms(row.first_ms-sent)}`;
  const before=(row.joined_ms!=null ? "等待已有查仓 "+ms(row.joined_ms)+"<br>" : "")+
    (row.queue_ms ? "请求排队 "+ms(row.queue_ms)+"<br>" : "")+
    (row.replace_ms ? "委托检查及换价 "+ms(row.replace_ms)+"<br>" : "");
  return `${before}${row.mode==="open"?"手动开仓 · 跳过查仓":wait}<br>本机送单累计 ${ms(sent)}${first}
    ${row.confirm_ms==null?"":`<br>首次状态至确认 ${ms(row.confirm_ms)}`}
    <br>送出至委托确认 ${ms(row.ack_ms==null?null:row.ack_ms-sent)}
    <br>服务端累计 ${ms(row.ack_ms)}`;
}
const previousHtml=new Map();
function updatePanel(id,html){
  if(previousHtml.get(id)===html)return;
  $(id).innerHTML=html;
  previousHtml.set(id,html);
}
function renderAccount() {
  const a=state.account.funds?.[0];
  updatePanel("metrics",`<small style="grid-column:1/-1">${practice?"本地模拟 · 初始资金 100 万元<br>刷新或退出将重置练习记录<br>练习保证金 15% · 无手续费":!state.connected?(a?"资金已断开，显示上次数据":"资金未连接"):state.funds_pending?"资金更新中，当前为上次查询值":"资金已同步"}</small>` + [["账户权益",a?.balance],["可用资金",a?.available],["持仓保证金",a?.margin],["持仓盈亏",a?.profit],
    ["冻结保证金",a?.frozen_margin],["冻结手续费",a?.frozen_commission]]
     .map(([label,n])=>`<div><span>${label}</span><b>${number(n)}</b></div>`).join(""));
  let headers, rows;
  if(detail==="current"){
    const latest=state.journal.slice(-1)[0];
    const open=currentOrders();
    const list=open.map(row=>`<li><button data-locate="${esc(row.symbol)}" data-level="${row.price}">${esc(row.symbol)} · ${esc(labelFor(row))} ${row.remaining} 手 · ${row.price}</button>
      ${state.connected && !row.external && ["1","3"].includes(row.status) ? `<button data-cancel="${esc(row.ref)}" ${row.canceling?"disabled":""}>${row.canceling?"撤单中":"撤单"}</button>`:""}</li>`).join("");
    updatePanel("account-table",`<div class="current-panel"><b>当前挂单 · ${open.length}</b>
      ${list?`<ul>${list}</ul>`:'<p>暂无挂单</p>'}
      ${latest?`<p>最近委托 ${esc(latest.symbol)} · ${esc(labelFor(latest))} ${latest.lots} 手 @ ${latest.price} · ${esc(statusName[latest.status]||latest.status)}</p>
       <p>${timingLines(latest)}</p>`:""}
       ${state.query_ms?.positions!=null?`<p>最近一次柜台查仓 ${state.query_ms.positions} ms</p>`:""}
      ${(state.events||[]).slice(-5).reverse().map(e=>`<p>${esc(e.symbol)} ${esc(labelFor(e))} ${e.fill_price??e.price} · ${({working:"挂单",filled:"成交",canceled:"撤单"})[e.kind]}
       <br>${practice?"本地模拟":"服务端 "+e.ms+" ms"}${observed.has(e.id)?` · 点价到页面 ${observed.get(e.id)} ms`:""}</p>`).join("")}</div>`);
    return;
  }
  if(detail==="positions"){
    headers=["合约","方向","持仓","今仓","冻结"];
    rows=(state.account.positions||[]).map(r=>[r.symbol,r.direction==="2"?"多":"空",r.position,r.today,r.frozen]);
  }else if(detail==="orders"){
    headers=["合约","操作","价格","已成 / 委托","状态"];
    rows=(state.account.orders||[]).slice().reverse().map(r=>[r[0],(r[5]==="0"?"买":"卖")+(r[6]==="0"?"开":r[6]==="3"?"平今":r[6]==="4"?"平昨":"平"),r[7],r[9]+" / "+r[8],statusName[r[4]]||r[4]]);
    const pending=state.journal.filter(r=>r.status==="sent"||r.status==="reject").slice().reverse().map(r=>[r.symbol,actionName[r.action],r.price,r.filled+" / "+r.lots,statusName[r.status]+(r.error?" "+r.error:"")]);
    rows.unshift(...pending);
  }else{
    headers=["合约","方向","成交价","手数","时间"];
    rows=(state.account.trades||[]).slice().reverse().map(r=>[r[0],(r[2]==="0"?"买":"卖")+(r[3]==="0"?"开":"平"),r[4],r[5],r[6]]);
  }
  updatePanel("account-table",`<table><thead><tr>${headers.map(h=>`<th>${h}</th>`).join("")}</tr></thead><tbody>${rows.length ? rows.map(r=>`<tr>${r.map(v=>`<td>${esc(v)}</td>`).join("")}</tr>`).join("") : '<tr><td colspan="5">暂无记录</td></tr>'}</tbody></table>`);
}
function render(){
  $("replace-mode").textContent=state.replace_mode==="A"?"A 模式 · 同向换价 · ":state.connected?"重启服务启用 A 模式 · ":"";
  const labels={closed:"休市，无法连接 SimNow",error:"连接错误：交易时段未连接 SimNow",
    connecting:"正在连接 SimNow",syncing:"SimNow 账户同步中",offline:"本机服务连接中断"};
  $("status").textContent=practice?"本地模拟 · 不发送至 SimNow":
    state.connected?"SimNow 已连接 · "+(state.market==="ready"?"天勤五档":"天勤未就绪"):
    labels[state.connection]||"正在连接 SimNow";
  $("status").classList.toggle("error",["error","offline"].includes(state.connection));
  if(!pressed){
    if(!ladderHeight)ladderHeight=$("ladders").clientHeight||innerHeight-62;
    const open=currentOrders();
    for(const symbol of symbols) ladder(symbol,open);
  }
  renderAccount();
}
$("modes").onclick=e=>{if(e.target.dataset.mode){mode=e.target.dataset.mode;for(const b of $("modes").children)b.classList.toggle("active",b.dataset.mode===mode);}};
$("details").onclick=e=>{if(e.target.dataset.detail){detail=e.target.dataset.detail;for(const b of $("details").children)b.classList.toggle("active",b.dataset.detail===detail);renderAccount();}};
$("follow").onclick = () => {
  following = !following;
  $("follow").setAttribute("aria-pressed", String(following));
  for (const view of views.values()) view.idleAt = 0;
  render();
};
$("ladders").addEventListener("click", event => {
  const symbol = event.target.closest("[data-center]")?.dataset.center;
  if (symbol) center(symbol);
});
$("ladders").addEventListener("wheel", event => {
  if (event.shiftKey || Math.abs(event.deltaX)>Math.abs(event.deltaY) || pressed) return;
  const symbol = event.target.closest("[data-ladder]")?.dataset.ladder;
  const view = views.get(symbol);
  if (!view?.anchor || !event.deltaY) return;
  event.preventDefault();
  view.idleAt = Date.now()+3000;
  view.anchor = Math.max(tickFor(symbol),snapPrice(symbol,view.anchor - Math.sign(event.deltaY)*3*tickFor(symbol)));
  render();
}, {passive:false});
function selectSymbol(symbol) {
  if (!symbol || symbol === selectedSymbol) return;
  selectedSymbol = symbol;
  for (const ladder of $("ladders").querySelectorAll("[data-ladder]"))
    ladder.classList.toggle("selected", ladder.dataset.ladder === symbol);
}

$("ladders").addEventListener("pointerover", event => {
  selectSymbol(event.target.closest("[data-ladder]")?.dataset.ladder);
});

async function sendCancel(ref) {
  if(!state.connected)return {error:"账户未连接，无法撤单"};
  if (cancelingRefs.has(ref)) return null;
  cancelingRefs.add(ref);
  try {
    const clickId=crypto.randomUUID();
    clicks.set(clickId,performance.now());
    if(practice){
      const result=practice.cancel(ref,clickId);
      refreshPractice();
      return result;
    }
    return await(await fetch("/api/cancel/"+encodeURIComponent(ref),{
      method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({click_id:clickId})
    })).json();
  } catch {
    return {error:"撤单结果未知，请查看账户委托"};
  } finally {
    cancelingRefs.delete(ref);
  }
}

window.addEventListener("keydown", async event => {
  if ($("picker").open || event.repeat || event.isComposing || event.ctrlKey || event.altKey || event.metaKey ||
      event.target.closest?.("input,textarea,select,[contenteditable=true]")) return;
  if (event.key==="Escape") {
    event.preventDefault();
    hideScale();
    center();
    return;
  }
  if (event.code!=="Space" && event.key!==" ") return;
  event.preventDefault();
  if (!selectedSymbol) {
    $("message").textContent="先将鼠标移到要撤单的合约盘口";
    return;
  }
  const symbol = selectedSymbol;
  const rows=state.journal.filter(row=>row.symbol===symbol && ["1","3"].includes(row.status) &&
      !row.canceling && !cancelingRefs.has(row.ref));
  if (!rows.length) {
    $("message").textContent=`${symbol} · 本交易台暂无可撤委托`;
    return;
  }
  $("message").textContent=`${symbol} · 正在发送 ${rows.length} 笔撤单请求`;
  for (const row of rows) {
    const result=await sendCancel(row.ref);
    if (result?.error) {$("message").textContent=result.error;return;}
  }
  $("message").textContent=practice?`${symbol} · 模拟挂单已撤销`:`${symbol} · 撤单请求已发送，等待柜台回报`;
});
new ResizeObserver(()=>{
  const h=$("ladders").clientHeight;
  if(h && h!==ladderHeight){ladderHeight=h;render();}
}).observe($("ladders"));
let resizeTimer;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(render,100);
});
$("account-table").onclick=async event=>{
  const button=event.target.closest("button");
  if (!button) return;
  const {locate,level,cancel}=button.dataset;
  if (locate) {
    selectSymbol(locate);
    const price=Number(level);
    views.set(locate,{...views.get(locate),anchor:price,idleAt:Date.now()+3000});
    inspected.set(locate,price);
    render();
    $("ladders").querySelector(`[data-ladder="${locate}"]`).scrollIntoView({block:"nearest",inline:"nearest"});
  }
  if (cancel) {
    button.disabled=true;
    const result=await sendCancel(cancel);
    if(result?.error) button.disabled=false;
    if (result) $("message").textContent=result.error||`委托 ${cancel} · ${practice?"模拟挂单已撤销":"撤单请求已发送"}`;
  }
};
$("ladders").addEventListener("contextmenu",e=>e.preventDefault());
let target=null;
$("ladders").addEventListener("pointerdown",e=>{
  selectSymbol(e.target.closest("[data-ladder]")?.dataset.ladder);
  target=e.target.closest("button[data-price]");
  if(target&&!target.disabled&&(e.button===0||e.button===2)) pressed=true;
});
window.addEventListener("pointercancel",()=>{pressed=false;target=null;});
window.addEventListener("blur",()=>{pressed=false;target=null;});
window.addEventListener("pointerup",async e=>{
  const button=e.target.closest("button[data-price]");
  const expected=target;
  target=null;pressed=false;
  if(!state.connected||!expected||button!==expected||button.disabled||![0,2].includes(e.button))return;
  const {symbol,side,price}=button.dataset;
  if(busy.has(symbol)){
    $("message").textContent=`${symbol} · 上次请求处理中，本次点击未送单`;
    return;
  }
  busy.add(symbol);
  const previous=currentOrders().find(r=>r.symbol===symbol && r.side===side && !r.external);
  const clickId=crypto.randomUUID();
  const pendingCell={symbol,side,price:Number(price),clickId};
  pendingCells.set(symbol,pendingCell);
  failedCell=null;
  requestAnimationFrame(render);
  clicks.set(clickId,performance.now());
  if (clicks.size>100) clicks.delete(clicks.keys().next().value);
  $("message").textContent=`${symbol} ${price} · 正在发送模拟委托`;
  try{
    const order={symbol,side,mode,replace_ref:previous?.ref??null,price:Number(price),
      lots:e.button===2?2:1,click_id:clickId};
    let result;
    if(practice){
      result=practice.order(order);
      refreshPractice();
      if(result.error || result.status!=="0")
        $("message").textContent=result.error||`${symbol} ${actionName[result.action]} ${price} · 模拟挂单 ${result.ref}`;
    }else{
      const response=await fetch("/api/order",{method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify(order)});
      result=await response.json();
      $("message").textContent=result.error||`${symbol} ${actionName[result.action]} ${price} · 委托 ${result.ref} 已送出`;
    }
    if(result.error)showFailure(pendingCell);
    else if(!state.journal.some(row=>row.click_id===clickId)) pendingCell.waiting=true;
    if(!result.error){detail="current";for(const b of $("details").children)b.classList.toggle("active",b.dataset.detail===detail);}
  }catch(error){showFailure(pendingCell);$("message").textContent="委托结果未知，请查看账户委托";}
  finally{busy.delete(symbol);if(!pendingCell.waiting)pendingCells.delete(symbol);render();}
});
// Older running servers expose cumulative volume only. Keep the baseline
// across UI redraws, and defer to the server whenever it supplies a tape.
function addLocalTape(books){
  for(const [symbol,book] of Object.entries(books)){
    if(Array.isArray(book.tape) || book.status!=="quoted") continue;
    const prev=state.books[symbol];
    book.tape=[];
    if(!prev || prev.status!=="quoted" || book.volume<prev.volume) continue;
    book.tape=prev.tape||[];
    const size=book.volume-prev.volume;
    if(!(size>0) || !book.last) continue;
    const bid=prev.bid?.[0]?.[0], ask=prev.ask?.[0]?.[0];
    const side=book.last>=ask?"buy":book.last<=bid?"sell":
      book.last>prev.last?"buy":book.last<prev.last?"sell":book.tape[0]?.[2]||"unknown";
    book.tape=[[book.last,size,side]];
  }
}
let lastSnapshot;
function update(raw){
  if(raw===lastSnapshot)return;
  const next=JSON.parse(raw);
  for(const row of next.journal){
    const pendingCell=pendingCells.get(row.symbol);
    if(pendingCell?.waiting && row.click_id===pendingCell.clickId)pendingCells.delete(row.symbol);
    if(row.status==="reject" && (clicks.has(row.click_id)||state.journal.some(old=>old.ref===row.ref)) && !state.journal.some(old=>old.ref===row.ref && old.status==="reject"))
      showFailure(row);
  }
  addLocalTape(next.books);
  state=next;
  handleEvents(state.events||[]);
  render();
  lastSnapshot=raw;
}
function disconnected(){
  lastSnapshot=null;
  state={...state,connected:false,connection:"offline"};
  pressed=false;
  target=null;
  render();
}
function connect(){
  const feed=new EventSource("/api/stream");
  feed.onmessage=e=>update(e.data);
  feed.onerror=()=>{
    feed.close();
    disconnected();
    poll(0);
  };
}
async function poll(n){
  try{update(await(await fetch("/api/state",{cache:"no-store"})).text());}
  catch(error){if(state.connection!=="offline")disconnected();}
  setTimeout(()=>n>=99?connect():poll(n+1),120);
}
function leaveLadder(destination){
  if(busy.size||cancelingRefs.size){
    $("message").textContent="请等待当前委托请求完成后再切换";
    return;
  }
  if(!practice && currentOrders().length &&
     !confirm("SimNow 仍有挂单，离开不会撤销这些挂单。继续？"))return;
  location.assign(destination);
}
$("returnHome").onclick=()=>leaveLadder("/Quant/baseline/index.html");
$("practice").onclick=()=>leaveLadder(practice?"/classic":"/classic?practice=1&home=1");
initWorkspace();
if(practice){
  document.body.classList.add("practice");
  document.title="本地模拟行情 · Quant";
  $("practice").textContent="进入 SimNow";
  $("returnHome").textContent="退出本地练习";
  $("account-title").textContent="本地模拟账户";

  refreshPractice();
  setInterval(()=>{practice.tick();refreshPractice();},500);
}else{
  render();
  connect();
}
