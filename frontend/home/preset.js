window.addEventListener("message", (e) => {
  if (e.source !== parent || !e.data?.contract) return;
  if(e.data.contract.series)return fixedPair(e.data);
  if(!live){setMarket(e.data);productNames=demoMarket.names;}
  const { symbol, period } = live?{symbol:e.data.contract.full, period:e.data.period}:demoMarket.selection;
  const id = "quant-selection";
  const old = model.pages.find((p) => p.id === id);
  if (
    old?.demoDay === e.data.day &&
    old?.charts[0]?.symbol === symbol &&
    old.charts[0]?.period === String(period) &&
    old.mode === "kline"
  ) {
    switchPage(old);
    return;
  }
  const next = {
    ...newConfig(symbol.split(".")[1]),
    id,
    demoDay: e.data.day,
    manualName: true,
    charts: [{ symbol, period: String(period), lines: [], ignored: [] }],
  };
  model.pages = model.pages.filter((p) => p !== old);
  model.pages.unshift(next);
  seriesCache.clear();
  switchPage(next);
});
parent.postMessage("ready", "*");
document.querySelector(".sr-inspector header strong").textContent = "Quant";

// Leave modified wheel gestures and scrollable controls to the workspace.
window.addEventListener(
  "wheel",
  (event) => {
    if (
      fixed || event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.altKey ||
      !event.deltaY
    )
      return;
    if (
      event.target.closest("dialog,.sr-float,select,textarea") ||
      document.querySelector("dialog[open]")
    )
      return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const unit =
      event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? innerHeight : 1;
    parent.postMessage({ scrollDelta: event.deltaY * unit }, "*");
  },
  { capture: true, passive: false },
);
const interactive =
  'button,select,[role="button"],[role="tab"],input[type="checkbox"],input[type="radio"]';
document.addEventListener(
  "pointerover",
  (e) => {
    const control = e.target.closest(interactive);
    if (control && !control.contains(e.relatedTarget))
      parent.postMessage("hover", "*");
  },
  true,
);
document.addEventListener(
  "click",
  (e) => {
    if (e.isTrusted && e.target.closest(interactive))
      parent.postMessage("select", "*");
  },
  true,
);
document.addEventListener("pointerdown",()=>parent.postMessage("desk-pointer","*"),true);
const fixed=new URLSearchParams(location.search).has("fixed");
let tradeMarks=[],fixedKey="",lastTapeVersion;
function fixedPair({contract:g,period}){
  if(!fixed||(simulated&&!g.tape))return;
  tradeMarks=[g.entry,g.exit];
  if(simulated&&g.tape){
    window.quantSimulation=true;
    demoMarket.tape=g.tape;
    demoMarket.selection={symbol:g.main,day:1};
    const [exchange,contract]=g.main.split(".");
    const code=contract.match(/^[A-Za-z]+/)[0];
    const main={symbol:g.main,exchange,code,name:g.title,kind:"future"};
    demoMarket.mains=[main];
    demoMarket.items=[main,...g.legs.map(symbol=>{
      const leg=DerivedSeries.parse(DerivedSeries.encode("otm",[symbol],true)).options[0];
      return {...main,symbol,kind:"option",underlying:leg.underlying,option_type:leg.side,strike:leg.strike};
    })];
    productNames={};
    for(const s of [g.main,...g.legs].filter(Boolean)){
      const [exchange,code]=s.split(".");
      (productNames[exchange]??={})[code.match(/^[A-Za-z]+/)[0]]=g.title;
    }
  }
  const key=[g.main,...g.legs,period].join("/");
  const changed=simulated&&lastTapeVersion!==g.tape?.version;
  lastTapeVersion=g.tape?.version;
  if(key===fixedKey){
    if(changed)seriesCache.clear();
    panels.forEach(p=>changed?refresh(p):p.schedule());
    return;
  }
  const entering=!fixedKey;
  fixedKey=key;
  if(simulated)seriesCache.clear();
  const charts=[{symbol:g.main||"",mode:"kline"},{mode:"otm",symbol:g.legs.length===2?
    DerivedSeries.encode("otm",g.legs,true,true):""}].map(c=>({...c,period:String(period||300),lines:[],ignored:[],view:{fit:true,offset:0,autoY:true,yBounds:null,yScale:1,yShift:0}}));
  const next={...newConfig(g.title),id:"expiry",layout:"free",mode:"mix",days:"7",
    tree:{axis:"column",a:0,b:1},charts};
  // Only replace the strategy tab. Keep the user's tabs, order and active workspace.
  const index=model.pages.findIndex(item=>item.id==="expiry");
  if(index>=0)model.pages.splice(index,1);
  next.manualName=true;
  next.name=g.title+" · 双图";
  model.pages.unshift(next);
  model.crosshairSync??=true;
  if(entering||!page||page.id==="expiry")switchPage(next);
  else {tabs();persist()}

}
if(fixed){
  window.isExpiryPair=()=>page?.id==="expiry"&&panels.length===2&&
    panels[1].symbol?.startsWith("@otm:")&&periodOf(panels[0])===periodOf(panels[1]);
  document.addEventListener("sr-page",()=>{
    document.documentElement.classList.toggle("expiry",page?.id==="expiry");
  });
  window.drawFills=(p,ctx,view,left,cw,yy,top,ph)=>{
    if(!window.isExpiryPair()||p!==panels[1])return;
    const labels=[];
    tradeMarks.forEach((m,k)=>{
      if(!m)return;
      const i=view.findLastIndex(b=>b.ts<=m.ts);
      const bar=view[i];
      if(!bar||bar.gap||!Number.isFinite(bar.close)||
         m.ts-bar.ts>=Number(p.el.querySelector(".period").value))return;
      // Match drawOptionOverlay's sum vertex exactly; fills can differ from bar closes.
      const x=left+(i+.5)*cw,y=yy(bar.close);
      const end=left+view.length*cw;
      const clock=new Date((m.ts+28800)*1000).toISOString().slice(11,19);
      const label=(k?"平仓 ":"卖开 ")+Number(m.price.toFixed(4))+" · "+clock;
      ctx.save();
      ctx.font='11px "Microsoft YaHei", sans-serif';
      ctx.textBaseline="middle";ctx.lineJoin="round";
      const width=ctx.measureText(label).width;
      const dir=x+width+19>end?-1:1;
      const tx=Math.max(left+2,Math.min(end-width-2,dir<0?x-width-14:x+14));
      const sign=k?1:-1;
      const limit=v=>Math.max(top+8,Math.min(top+ph-8,v));
      // Prefer the less crowded side of the curve and keep nearby labels separate.
      const candidates=[17,-17,33,-33,49,-49].map(d=>limit(y+sign*d));
      function cost(v){
        let n=Math.abs(v-y)*.08+(Math.abs(v-y)<10?50:0);
        if(labels.some(l=>tx<l.x+l.width+5&&tx+width+5>l.x&&Math.abs(l.y-v)<16))n+=1000;
        for(let q=Math.max(0,Math.floor((tx-left)/cw));q<view.length&&left+q*cw<tx+width;q++){
          const b=view[q];
          if(!b.gap&&[b.close,b.C,b.P].some(price=>Math.abs(yy(price)-v)<9))n+=2;
        }
        return n;
      }
      const ty=candidates.reduce((best,v)=>cost(v)<cost(best)?v:best);
      labels.push({x:tx,y:ty,width});
      const ink=k?"#864319":"#105c52";
      ctx.strokeStyle=ink;ctx.fillStyle=ink;ctx.lineWidth=.85;
      const edge=dir<0?tx+width+3:tx-3;
      ctx.beginPath();ctx.moveTo(x,y);ctx.lineTo(edge-dir*4,ty);ctx.lineTo(edge,ty);ctx.stroke();
      ctx.beginPath();ctx.arc(x,y,2.3,0,Math.PI*2);ctx.fill();
      ctx.textAlign="left";ctx.strokeStyle="rgba(238,238,238,.94)";ctx.lineWidth=3;
      ctx.strokeText(label,tx,ty);ctx.fillText(label,tx,ty);
      ctx.restore();
    });
  };
}

if(fixed){
  // Use the futures clock for both panes. Never invent a quote for a missing option minute.
  window.expiryRange=(p,all)=>{
    const [future,options]=panels;
    const end=(future?.allBars?.at(-1)??all.at(-1))?.ts;
    const recent=all.filter(b=>b.ts>end-Number(page.days||7)*86400);
    const timeline=p===future?recent:future?.bars;
    if(!timeline?.length||!options?.allBars?.length)return recent;
    const byTime=new Map(options.allBars.map(b=>[b.ts,b]));
    const aligned=timeline.map(({ts})=>byTime.get(ts)??{ts,gap:true,close:NaN});
    if(p===options)return aligned;
    options.bars=aligned;
    mark(options);
    options.schedule();
    return recent;
  };
  window.alignExpiry=p=>{
    if(!window.isExpiryPair()||p.dead||p.replay||!p.bars.length)return;
    const other=panels.find(q=>q!==p);
    const keys=["fit","count","offset","follow"];
    const state=keys.map(k=>p[k]).join("/");
    if(state===p.lastExpiryView||!other)return;
    p.lastExpiryView=state;
    for(const key of keys)other[key]=p[key];
    other.lastExpiryView=state;
    updateButtons(other);
    other.schedule();
  };
}
