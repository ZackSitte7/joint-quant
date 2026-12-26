// Independent, in-browser strategy simulation. No account, watch or order endpoints.
const simulation=(()=>{
  const plans=new Map(),key="quant-sim-products-v1";
  const enabled=new Set(JSON.parse(localStorage.getItem(key)||"[]"));
  const code=g=>g.series.replace(/\d+$/,"");
  const time=s=>new Date(s*1000+28800000).toISOString().slice(0,19).replace("T"," ");
  const on=g=>enabled.has(code(g));
  // Same exchange closures as backend/market/silver_hours.py.
  const closed=new Set(["2026-01-01", "2026-01-02", "2026-01-03", "2026-02-15", "2026-02-16", "2026-02-17", "2026-02-18", "2026-02-19", "2026-02-20", "2026-02-21", "2026-02-22", "2026-02-23", "2026-04-04", "2026-04-05", "2026-04-06", "2026-05-01", "2026-05-02", "2026-05-03", "2026-05-04", "2026-05-05", "2026-06-19", "2026-06-20", "2026-06-21", "2026-09-25", "2026-09-26", "2026-09-27", "2026-10-01", "2026-10-02", "2026-10-03", "2026-10-04", "2026-10-05", "2026-10-06", "2026-10-07", "2027-01-01", "2027-01-02", "2027-01-03", "2027-02-05", "2027-02-06", "2027-02-07", "2027-02-08", "2027-02-09", "2027-02-10", "2027-02-11", "2027-02-12", "2027-02-13", "2027-04-03", "2027-04-04", "2027-04-05", "2027-05-01", "2027-05-02", "2027-05-03", "2027-05-04", "2027-05-05", "2027-06-09", "2027-09-15", "2027-10-01", "2027-10-02", "2027-10-03", "2027-10-04", "2027-10-05", "2027-10-06", "2027-10-07"]);
  function nextMorning(g){
    if(!g.open_at)return null;
    const now=time(Date.now()/1000).slice(0,16);
    for(let t=stamp(g.open_at);;t+=86400){
      const at=time(t).slice(0,16),day=at.slice(0,10);
      if(day>=g.expiry)return null;
      if(at>=now&&!closed.has(day)&&![0,6].includes(new Date(day).getUTCDay()))return at;
    }
  }
  const state=g=>plans.get(g.series)?.state||(nextMorning(g)?(on(g)?"armed":"off"):"missed");
  const stamp=at=>Date.parse(at.replace(" ","T")+":00+08:00")/1000;
  let version=0;

  // Read-only prices and specifications. Never route practice orders to the broker.
  const loading=new Map();
  async function catalog(path){
    const response=await fetch("/api/catalog/"+path,{cache:"no-store"});
    if(!response.ok)throw Error("合约报价暂不可用");
    return response.json();
  }
  async function seed(g,at){
    const main=mains.find(m=>m.code===productCode(g.series)&&m.exchange===g.series.split(".")[0])?.symbol||g.underlying;
    const read=()=>catalog("volume?symbol="+encodeURIComponent(g.series));
    const {quotes}=await read().catch(async()=>{
      await catalog("contracts?code="+encodeURIComponent(productCode(g.series)));
      return read();
    });
    const underlying=quotes[g.underlying]?.price;
    const spot=quotes[main]?.price;
    if(!(spot>0))throw Error("暂无主力期货报价");
    const legs=["C","P"].map(kind=>g.options.filter(([s,k,x])=>{
      const v=quotes[s]?.price;
      return underlying>0&&k===kind&&(kind==="C"?x>underlying:x<underlying)&&v>10&&v<100;
    }).sort(([a],[b])=>quotes[b].price-quotes[a].price)[0]?.[0]);
    if(!legs.every(Boolean))legs.length=0;
    const symbols=[main,...legs];
    const {specs}=await catalog("specs?"+symbols.map(s=>"symbol="+encodeURIComponent(s)).join("&"));
    const ticks={},base={};
    for(const symbol of symbols){
      ticks[symbol]=specs[symbol].price_tick;
      base[symbol]=quotes[symbol].price;
    }
    const plan={at,legs,stage:0,tape:{open:stamp(at||g.open_at||g.expiry+" 09:00"),main,
      version:++version,closed:[...closed],base,ticks,points:[]}};
    for(const leg of legs){
      const symbol=shortCode(leg);
      practice.add(symbol,{price:base[leg],tick:ticks[leg],multiplier:specs[leg].volume_multiple});
      const book=practice.books[symbol];
      book.lower=ticks[leg];book.upper=Math.max(book.upper,base[leg]*3);
    }
    plans.set(g.series,plan);
    return plan;
  }
  async function prepare(g,force=false){
    const old=plans.get(g.series),at=nextMorning(g);
    if(old&&(old.state||(!force&&old.at===at)))return old;
    if(!loading.has(g.series))loading.set(g.series,seed(g,at).finally(()=>loading.delete(g.series)));
    return loading.get(g.series);
  }
  function point(p,prices,ts){
    const source=replayDay[p.tape.points.length];
    const values={[p.tape.main]:+(p.tape.base[p.tape.main]*source[3]/replayDay[0][3]).toFixed(3)};
    p.legs.forEach((s,i)=>{
      const book=practice.books[shortCode(s)];
      book.last=prices[i];practice.quote(shortCode(s),0);
      book.last=prices[i];book.stamp=time(ts);
      values[s]=prices[i];
    });
    p.tape.points.push({ts,values});p.tape.version=++version;
    for(const row of practice.orders)if(row.status==="3"&&p.legs.map(shortCode).includes(row.symbol))practice.match(row);
  }
  function execute(p,open,ts){
    const fills=[];
    for(const s of p.legs){
      const symbol=shortCode(s),book=practice.books[symbol];
      const row=practice.order({symbol,side:open?"sell":"buy",price:(open?book.bid:book.ask)[0][0],
        lots:1,mode:open?"open":"close",replace_ref:null,click_id:crypto.randomUUID()});
      if(row.status!=="0"){p.state="review";p.note=row.error||"请核对模拟委托";return}
      fills.push(practice.events.at(-1).fill_price);
    }
    p[open?"entry":"exit"]={ts,price:+(fills[0]+fills[1]).toFixed(2)};
    p.state=open?"holding":"done";
  }
  function advance(g,p){
    if(state(g)!=="armed")return;
    const symbols=new Set(g.options.map(([s])=>shortCode(s)));
    if(practice.positions.some(r=>symbols.has(r.symbol))||practice.orders.some(r=>r.status==="3"&&symbols.has(r.symbol))){
      p.state="review";p.note="本期存在持仓或挂单";return;
    }

    if(p.legs.length!==2){p.note="无符合条件的组合";return}
    point(p,p.legs.map(s=>p.tape.base[s]),p.tape.open);
    execute(p,true,p.tape.open);
    p.pct=0;
  }
  function queueScenario(p,name){
    const paths={protect:[12,1],back:[32,-1],up:[81],down:[-51],zero:[null]};
    const targets=paths[name];
    if(!targets)return;
    const left=replayDay.length-p.tape.points.length;
    if(left<targets.length*3){report("当日剩余分钟不足，请重置后演练");return}
    const length=Math.min(48,Math.floor(left/targets.length));
    p.path=[];
    let start=p.legs.map(s=>p.tape.points.at(-1).values[s]);
    let from=p.tape.points.length-1;
    for(const target of targets){
      const end=p.legs.map((s,i)=>target===null?(i?p.tape.base[s]:0):p.tape.base[s]*(1-target/100));
      for(let j=1;j<=length;j++){
        const ratio=j/length;
        const values=start.map((v,i)=>{
          // Preserve observed deviations from the sample trend between scenario anchors.
          const field=i+5,first=replayDay[from][field],last=replayDay[from+length][field];
          const residual=(replayDay[from+j][field]-first-ratio*(last-first))/first;
          return +Math.max(0,v+(end[i]-v)*ratio+v*residual).toFixed(1);
        });
        p.path.push(values);
      }
      from+=length;start=end;
    }
    p.playing=true;
  }
  function move(p){
    const index=p.tape.points.length;
    if(index>=replayDay.length){p.playing=false;return}
    const ts=p.tape.open+minuteOffset(index);
    let prices=p.path?.length?p.path.shift():p.legs.map((s,i)=>
      +(p.tape.base[s]*replayDay[index][i+5]/replayDay[0][i+5]).toFixed(1));
    prices=prices.map((price,i)=>{
      const tick=p.tape.ticks[p.legs[i]];
      return price===0?0:+(Math.max(1,Math.round(price/tick))*tick).toFixed(6);
    });
    point(p,prices,ts);
    if(p.state!=="holding")return;
    const pct=p.pct=+(100*(1-(prices[0]+prices[1])/p.entry.price)).toFixed(5);
    p.stage=Math.max(p.stage,pct>=30?2:pct>=10?1:0);
    p.reason=prices.includes(0)?"单腿归零":pct>=80?"止盈":pct<=-50?"止损":
      p.stage&&pct<=(p.stage===1?2:0)?"阶段回撤":"";
    if(p.reason){p.path=[];p.playing=false;execute(p,false,ts)}
  }
  function redraw(){
    if(!current?.series)return;
    refreshPlan(++planVersion);
    loadChart();renderPractice();
  }
  function controls(g,plan){
    const p=plans.get(g.series);
    $("simControls").hidden=false;
    $("simExit").hidden=false;
    $("simExit").onclick=()=> $("toggleMode").click();
    $("simExit").textContent="退出模拟数据";
    $("playSim").disabled=p.state!=="holding";
    $("playSim").textContent=p.playing?"暂停行情":p.path?.length?"继续快放":"播放行情";
    $("playSim").disabled ||= p.tape.points.length>=replayDay.length;
    $("playSim").onclick=()=>{p.playing=!p.playing;redraw()};
    $("simTime").textContent=(p.playing&&p.path?.length?"快放 · ":"模拟时钟 · ")+time(p.tape.points.at(-1)?.ts??p.tape.open-60).slice(5,16);
    $("advance").disabled=plan.state!=="armed"||p.legs.length!==2;
    $("advance").onclick=async()=>{
      $("advance").disabled=true;
      try{
        const fresh=await prepare(g,true);
        if(current===g&&prepared){advance(g,fresh);redraw()}
      }catch(e){report(e.message);$("advance").disabled=false}
    };
    $("exercise").disabled=p.state!=="holding";
    $("exercise").onchange=e=>{
      queueScenario(p,e.target.value);
      e.target.value="";
      redraw();
    };
    $("restartSim").onclick=()=>{
      if(!confirm("清空当前标签页的全部模拟资金记录、持仓与委托并重新演练？品种开关保留。"))return;
      Object.assign(practice,new PracticeMarket([]));lastEvent=0;
      plans.clear();g.books=[];redraw();
    };
  }
  async function request(path,data){
    const url=new URL(path,location.origin+"/"),q=url.searchParams;
    if(url.pathname==="/expiry-switches")return {items:Object.fromEntries(chains.map(g=>[g.series,
      {enabled:on(g),at:plans.get(g.series)?.state?plans.get(g.series).at:nextMorning(g),state:state(g)}]))};
    if(url.pathname==="/bars")return simBars((await prepare(current)).tape,q.get("symbol"),+q.get("period"));
    if(url.pathname!=="/expiry-plan")throw Error("模拟模式不访问交易服务");
    const g=chains.find(c=>c.series===q.get("series"));
    if(!g)throw Error("未找到真实到期月份");
    const main=mains.find(m=>m.code===productCode(g.series)&&m.exchange===g.series.split(".")[0]);
    g.main=main?.symbol||g.underlying;
    if(data){
      const p=plans.get(g.series);
      if(data.action==="takeover"&&p){p.playing=false;p.state="review";p.note="已人工接管"}
      else if(data.action==="arm")enabled.add(code(g));
      else enabled.delete(code(g));
      localStorage.setItem(key,JSON.stringify([...enabled]));
    }
    if(q.has("brief"))return {enabled:on(g)};
    const p=await prepare(g);
    return {...p,state:state(g),enabled:on(g)};
  }
  async function start(){
    try{mains=(await api("catalog/products")).items}
    catch{setConnection("模拟数据 · 等待品种目录");setTimeout(start,4000);return}
    setConnection("模拟数据 · 真实到期日历 · 本地成交");
    await loadCalendar();
    setInterval(()=>{
      for(const p of plans.values()){
        if(!p.playing||p.state!=="holding")continue;
        const fast=!!p.path?.length;
        if(!fast&&performance.now()-(p.lastTick??0)<950)continue;
        p.lastTick=performance.now();
        for(let n=0;n<(fast?3:1)&&p.playing;n++)move(p);
        if(current?.series&&plans.get(current.series)===p)redraw();
        else syncSummary(practice.funds());
      }
    },240);
    setInterval(()=>{
      const now=time(Date.now()/1000).slice(0,16);
      for(const g of chains)if(on(g)&&nextMorning(g)===now&&state(g)==="armed"){
        prepare(g,true).then(p=>{
          if(p.at===time(Date.now()/1000).slice(0,16)){advance(g,p);redraw()}
        }).catch(e=>report(e.message));
      }
    },1000);
  }
  return {request,controls,start};
})();
