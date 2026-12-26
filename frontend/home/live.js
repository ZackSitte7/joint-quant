// SimNow and the practice engine never share a transport.
let chartPending=false;
let chains=[],mains=[],chartBars=[],chartKey="",chartVersion=0,calendarVersion=0;
const shortCode=s=>s.slice(s.indexOf(".")+1);
const productCode=s=>shortCode(s).match(/^[a-z]+/i)[0];
const productTitle=s=>mains.find(m=>m.code===productCode(s))?.name||productCode(s);
const dateKey=m=>m.getFullYear()+"-"+String(m.getMonth()+1).padStart(2,"0");
const report=text=>$("report").textContent=text;
const emptyFunds={balance:null,available:null,margin:null,frozen_margin:null,profit:null};
async function api(path,data){
  if(simulated && !["expiries","catalog/products"].includes(path.split("?")[0]))
    return simulation.request(path,data);
  const response=await fetch("/api/"+path,data?{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(data)}:{cache:"no-store"});
  const value=await response.json();
  if(!response.ok||value.error||value.ok===false)throw Error(value.error||"服务暂不可用");
  return value;
}
const busy=new Set(),canceling=new Set(),orderIds=new Set();
let fundsPending=false,accountReady=false,quotesReady=false,accountFunds=null,orderHistory=[];
function isFresh(book){
  if(!book?.stamp)return false;
  const t=Date.parse(book.stamp.slice(0,23).replace(" ","T")+"+08:00");
  const age=Date.now()-t;
  return age>=0&&age<8000;
}
const broker={
  books:{},orders:[],positions:[],trades:[],events:[],
  funds:()=>accountFunds||emptyFunds,
  async order(order){
    if(!accountReady||!quotesReady)return report("SimNow 或天勤未连接，未送单");
    const {symbol,side,price,lots,click_id}=order;
    if(!isFresh(broker.books[symbol]))return report(symbol+" · 行情停更，未送单");
    if(busy.has(symbol))return report(symbol+" · 上一笔处理中");
    if(broker.orders.some(r=>r.symbol===symbol&&r.side===side&&r.external))return report("存在其他会话的同向委托，请先核对");
    busy.add(symbol);
    orderIds.add(click_id);
    if(orderIds.size>500)orderIds.delete(orderIds.values().next().value);
    report(symbol+" · 送单中");
    const started=performance.now();
    try{
      const result=await api("order",order);
      if(!broker.events.some(e=>e.click_id===click_id))
        report(symbol+" "+(side==="buy"?"买":"卖")+(result.action.endsWith("open")?"开":"平")+" "+lots+" 手 @ "+price+" · 已送出 "+Math.round(performance.now()-started)+" ms");
      viewIndex=1;
    }catch(e){report(symbol+" · "+e.message+"，请核对委托");}
    finally{busy.delete(symbol);}
  },
  async cancel(ref){
    if(!accountReady)return report("账户未连接，不能撤单");
    if(canceling.has(ref))return;
    const click_id=crypto.randomUUID();
    canceling.add(ref);orderIds.add(click_id);
    report(ref+" · 撤单请求中");
    try{await api("cancel/"+encodeURIComponent(ref),{click_id});}
    catch(e){report(ref+" · "+e.message+"，请核对委托");}
    finally{canceling.delete(ref);}
  }
};
function setConnection(text){
  $("linkState").textContent=text;
  document.querySelector(".funds>small").textContent=text;
}
function applyState(s){
  const becameReady=!quotesReady&&s.market==="ready";
  accountReady=s.connected;
  quotesReady=s.market==="ready";
  if(becameReady&&prepared)watchBooks();
  const a=s.account;
  const status=accountReady?"SimNow 已连接":({closed:"休市 · SimNow 未连接",error:"SimNow 连接失败",syncing:"账户同步中"}[s.connection]||"SimNow 未连接");
  setConnection(status+(quotesReady?" · 天勤行情":" · 天勤未就绪"));
  fundsPending=s.funds_pending;
  accountFunds=a.funds?.[0]||null;
  broker.positions=a.positions||[];
  broker.books=s.books;
  broker.trades=a.trades||[];
  orderHistory=a.orders||[];
  broker.orders=s.journal.filter(r=>["1","3","a","sent"].includes(r.status));
  for(const r of orderHistory){
    if(!["1","3","a"].includes(r[4])||s.journal.some(x=>x.symbol===r[0]&&x.ref===r[3]&&x.status===r[4]))continue;
    broker.orders.push({symbol:r[0],side:r[5]==="0"?"buy":"sell",bucket:r[6]!=="0",price:+r[7],remaining:r[8]-r[9],external:true,status:r[4]});
  }
  const latest=s.journal.at(-1);
  if(latest){
    const ms=n=>n==null?"—":Math.round(n)+" ms";
    $("report").title=latest.symbol+" · 排队 "+ms(latest.queue_ms)+" · 查仓 "+ms(latest.position_ms)+
      " · 送出 "+ms(latest.sent_ms)+" · 确认 "+ms(latest.ack_ms)+" · 撤单回报 "+ms(latest.cancel_trace?.await_callback);
  }
  const initial=broker.events.length===0&&lastEvent===0;
  broker.events=s.events;
  if(initial&&!orderIds.size)lastEvent=s.events.at(-1)?.id||0;
  const event=s.events.filter(e=>e.id>lastEvent&&!e.silent&&orderIds.has(e.click_id)).at(-1);
  if(event){
    report(event.symbol+" · "+({working:"挂单",filled:"成交",canceled:"撤单"}[event.kind]||event.kind)+" @ "+(event.fill_price??event.price)+" · "+event.ms+" ms");
    if(event.kind==="filled")viewIndex=0;
  }
  for(const r of s.journal)if(r.status==="reject"&&orderIds.delete(r.click_id))report(r.symbol+" · "+(r.error||"委托被拒"));
  soundReports();
  if(prepared)renderPractice();
  else syncSummary(broker.funds());
}
function offline(){
  accountReady=quotesReady=false;
  setConnection("本机连接中断 · 数据已停更");
  if(prepared){report("连接中断，禁止交易");renderPractice();}
}
async function watchBooks(){
  if(!live||!prepared)return;
  const codes=current.books;
  try{
    const result=await api("watch",codes);
    if(result.missing?.length)report("未上市或已到期 "+result.missing.join("、"));
  }catch(e){report(e.message);}
}
function makeContract(g,[full,type,strike]){
  return {full,symbol:shortCode(full),title:productTitle(g.series),call:type==="C",strike,expiry:g.expiry,
    price:null,value:null,underlying:g.underlying,books:[full,g.underlying||g.options?.find(x=>x[1]!==type&&x[2]===strike)?.[0]].filter(Boolean)};
}
function realCalendar(m,d,n,start){
  const key=dateKey(m),version=++calendarVersion;
  const series=chains.filter(g=>g.expiry.startsWith(key));
  const unique=new Set();
  for(const g of series){
    const key=g.expiry+productCode(g.series);
    if(unique.has(key))continue;
    unique.add(key);
    const num=+g.expiry.slice(-2);
    events[num]=(events[num]||0)+1;
  }
  day=d??Number(Object.keys(events)[0]||(!offset?today.getDate():1));
  $("month").textContent=m.getFullYear()+" 年 "+(m.getMonth()+1)+" 月";
  $("days").innerHTML=Array.from("一二三四五六日",x=>"<small>"+x+"</small>").join("")+
    Array.from({length:42},(_,i)=>{
      const x=i-start+1;
      if(x<1||x>n)return "<div></div>";
      return '<button class="'+(events[x]?"has ":"")+(day===x?"active ":"")+(!offset&&x===today.getDate()?"today":"")+'" onclick="calendar('+x+')">'+x+(events[x]?"<span>"+events[x]+" 种</span>":"")+"</button>";
    }).join("");
  $("date").textContent=(m.getMonth()+1)+" 月 "+day+" 日";
  $("count").textContent=(events[day]||0)+" 种";
  const active=series.filter(g=>+g.expiry.slice(-2)===day);
  showProducts(active);
}
async function loadCalendar(){
  try{
    const data=await api("expiries");
    chartCompanion=!data.direct_charts&&location.port==="5353";
    if(!data.ready)throw Error();
    chains=data.groups.sort((a,b)=>a.expiry.localeCompare(b.expiry));
    const next=chains.find(g=>g.expiry>=dateKey(base));
    if(next)offset=(+next.expiry.slice(0,4)-base.getFullYear())*12+Number(next.expiry.slice(5,7))-1-base.getMonth();
    calendar();
  }catch{
    $("total").textContent="等待天勤合约目录";
    setTimeout(loadCalendar,4000);
  }
}
async function loadChart(refresh=false){
  if(refresh&&chartPending)return;
  if(!current?.full||$("detail").hidden)return;
  const c=current,step=+$("period").value*60,version=++chartVersion;
  const key=[c.full,step,mode].join("/");
  if(key!==chartKey){chartKey=key;chartBars=[];draw();$("quote").textContent="";}
  $("note").textContent=mode==="v"?"时间价值 · 按相同时间的期权和标的收盘价计算":"天勤行情 · "+c.full;
  if(mode==="v"&&!c.underlying){$("note").textContent="暂缺标的行情";return;}
  chartPending=true;
  const bars=s=>api("bars?preview=1&days=7&symbol="+encodeURIComponent(s)+"&period="+step).then(x=>x.bars);
  try{
    const [data,source]=await Promise.all([bars(c.full),mode==="v"?bars(c.underlying):[]]);
    if(version!==chartVersion)return;
    const underlying=new Map(source.map(b=>[b.ts,b.close]));
    chartBars=data.filter(b=>Number.isFinite(b.close)&&(mode!=="v"||underlying.has(b.ts))).map(b=>{
      const value=b.close-Math.max(0,(underlying.get(b.ts)-c.strike)*(c.call?1:-1));
      const stamp=new Date((b.ts+8*3600)*1000).toISOString();
      const time=(c.series?stamp.slice(5,10)+" ":"")+stamp.slice(11,16);
      return mode==="v"?{time,c:value,hi:value,lo:value}:{time,c:b.close,o:b.open,hi:b.high,lo:b.low};
    });
    if(!chartBars.length)$("quote").textContent="暂无可用行情";
    draw();
  }catch{if(version===chartVersion)$("note").textContent="图表未更新，等待天勤行情";}
  finally{if(version===chartVersion)chartPending=false;}
}
function startWorkspace(){
  if(!served){
    $("classic").href="http://127.0.0.1:5353/";
    $("classic").textContent="打开 SimNow 交易台";
    $("toggleMode").hidden=true;
  }

  $("toggleMode").textContent=live?"模拟数据":"退出模拟数据";
  $("toggleMode").onclick=()=>{
    if(busy.size||canceling.size)return report("请等待当前请求结束");
    if(live&&broker.orders.length&&!confirm("切换不会撤销 SimNow 委托，确认离开？"))return;
    location.assign(location.pathname+(live?"?practice=1":""));
  };
  if(simulated){
    $("classic").hidden=true;
    $("simLabel").textContent="模拟数据";
    setConnection("模拟数据 · 独立账户");
    contracts=[];syncSummary(practice.funds());
    simulation.start();
    return;
  }
  if(!live)return;
  $("simLabel").textContent="SimNow";
  $("dayProfit").previousElementSibling.textContent="持仓盈亏";
  setConnection("SimNow 连接中");
  contracts=[];syncSummary(emptyFunds);
  setupPicker();
  loadCalendar();
  const stream=new EventSource("/api/stream");
  stream.onmessage=e=>applyState(JSON.parse(e.data));
  stream.onerror=offline;
  setInterval(watchBooks,40000);
  setInterval(()=>{
    if(prepared&&pair.some(s=>broker.books[s]&&!isFresh(broker.books[s])))renderPractice();
  },1000);
  setInterval(()=>{if(prepared&&!document.hidden)loadChart(true);},12000);
}
