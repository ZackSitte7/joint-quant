const phases={off:"动态预览",armed:"等待开盘",opening:"开仓中",holding:"持仓监控",closing:"平仓中",done:"已平仓",review:"需人工核对",missed:"本期不再开仓",legacy:"仅预览"};
let planTimer,planVersion=0;
function showProducts(groups){
  const productsByCode=new Map();
  for(const g of groups){
    const code=productCode(g.series);
    const main=mains.find(m=>m.code===code && m.exchange===g.series.split(".")[0]);
    if(!productsByCode.has(code)||main?.symbol===g.series)
      productsByCode.set(code,{...g,title:main?.name||code,main:main?.symbol,books:[]});
  }
  contracts=[...productsByCode.values()];
  $("when").textContent=$("date").textContent;
  $("total").textContent=contracts.length+" 个品种到期";
  $("calendarHint").textContent="日期下方为到期品种数";
  $("filters").textContent="策略按品种保存";
  $("list").innerHTML=contracts.length?
    '<table class="seriesList"><thead><tr><th>品种 / 月份</th><th>主力期货</th><th>开仓时间 · 北京</th><th>自动双卖</th><th></th></tr></thead><tbody>'+
    contracts.map((g,i)=>'<tr tabindex="0" onclick="openChart('+i+')" onkeydown="if(event.target===this&&event.key===&quot;Enter&quot;)openChart('+i+')"><td><b>'+g.title+'</b><small>'+shortCode(g.series)+'</small></td><td>'+(g.main?shortCode(g.main):'—')+'</td><td class="openTime">读取中</td><td><button class="productSwitch" role="switch" aria-label="'+g.title+' 自动双卖" aria-checked="false" disabled><span>—</span></button></td><td>↗</td></tr>').join("")+'</tbody></table>':
    '<div id="empty">当日无到期品种</div>';
  document.querySelectorAll(".productSwitch").forEach((button,i)=>{
    button.onclick=e=>{e.stopPropagation();toggleProduct(button,contracts[i])};
  });
  syncSwitches();
}
let switchRequest=0;
async function syncSwitches(){
  const request=++switchRequest;
  const items=await api("expiry-switches").then(r=>r.items).catch(()=>null);
  if(request!==switchRequest)return;
  $("filters").textContent=items?"策略按品种保存":"重启 Quant 服务后可设置策略";
  document.querySelectorAll(".productSwitch").forEach((button,i)=>{
    const g=contracts[i],plan=items?.[g.series];
    if(button.dataset.saving)return;
    button.disabled=!plan;
    button.setAttribute("aria-checked",String(!!plan?.enabled));
    button.firstElementChild.textContent=plan?(plan.enabled?"开":"关"):"—";
    button.closest("tr").querySelector(".openTime").textContent=!plan?"—":
      ["off","armed"].includes(plan.state)?plan.at.slice(5):phases[plan.state];
    button.title=plan?.enabled?"关闭后不再自动开新仓，已有持仓仍受管理":"开启后后续月份自动沿用";
  });
}
async function toggleProduct(button,g){
  const on=button.getAttribute("aria-checked")!=="true";
  if(on&&!confirm("开启 "+g.title+"（"+productCode(g.series)+"）的 "+(simulated?"本地模拟":"SimNow")+" 自动双卖？后续月份持续生效。到期前三个交易日内，在下一次可用早盘按买一价卖开 C、P 各一手。两腿可能分别成交，到期日不开新仓。"))return;
  button.dataset.saving="1";
  button.disabled=true;
  try{
    await api("expiry-plan?brief=1&series="+encodeURIComponent(g.series),{action:on?"arm":"stop"});
  }catch(e){alert(e.message)}
  finally{delete button.dataset.saving;syncSwitches()}
}
if(served)setInterval(()=>{if(!prepared&&!document.hidden&&document.querySelector(".productSwitch"))syncSwitches()},10000);
function resetPlan(){
  clearTimeout(planTimer);planVersion++;
  terminal.classList.remove("fixedPair");
  $("strategy").hidden=true;
  $("simControls").hidden=true;
  $("connection").style.display="";
  $("v").hidden=false;
  $("back").textContent="← 合约";
  chartVersion++;chartPending=false;chartKey="";chartBars=[];
  desk.removeAttribute("src");loaded=false;
  current=null;
  syncSwitches();
}
function leavePlan(){

  go(1);
}
function loadMainPreview(g){
  $("code").textContent=g.main?shortCode(g.main):"等待主力合约";
  g.full=g.main;
  g.future=true;
  if(g.full)switchMode("k");
  else{
    $("quote").textContent="";
    $("note").textContent="暂无主力期货行情";
    draw();
  }
}
function openPlan(g){
  if(prepared)closeDesk();
  current={...g,books:[],legs:[],symbol:shortCode(g.series)};
  prepared=true;
  terminal.classList.add("fixedPair");
  $("strategy").hidden=false;
  $("productName").textContent=g.title+" · "+current.symbol;
  $("timing").textContent=g.expiry+" 到期";
  $("phaseName").textContent="筛选虚值 C / P";
  $("planInfo").textContent="10 < 最新价 < 100，各取最接近 100 的合约";
  $("armPlan").hidden=true;
  document.body.style.height="300dvh";
  $("home").hidden=true;
  $("detail").hidden=false;
  $("back").textContent="← 品种";
  $("name").textContent=g.title+" · 主力期货";
  $("v").hidden=true;
  loadMainPreview(current);
  report(simulated?"模拟数据 · 本地成交":"SimNow · 正在读取策略状态");
  selectBooks();expandDesk(0,true);
  loaded=false;
  desk.src="desk.html?fixed=1"+(simulated?"&practice=1":"");
  refreshPlan(++planVersion);
}
async function legacyPreview(g){
  const {quotes}=await api("catalog/volume?symbol="+g.series);
  const u=quotes[g.underlying]?.price;
  const legs=["C","P"].map(side=>g.options.filter(([s,k,x])=>k===side&&
    (side==="C"?x>u:x<u)&&quotes[s]?.price>10&&quotes[s].price<100)
    .sort(([a],[b])=>quotes[b].price-quotes[a].price)[0]?.[0]);
  return {legs:legs.every(Boolean)?legs:[],state:"legacy",note:"重启 Quant 服务后可启用策略"};
}
async function refreshPlan(version,action){
  const g=current;
  clearTimeout(planTimer);
  const button=$("armPlan");
  try{
    const plan=await api("expiry-plan?series="+encodeURIComponent(g.series),action?{action}:null)
      .catch(e=>{if(!action&&e instanceof SyntaxError)return legacyPreview(g);throw e});
    if(version!==planVersion)return;
    if(!g.main){
      const item=mains.find(m=>m.code===productCode(g.series)&&m.exchange===g.series.split(".")[0]);
      if(item){g.main=item.symbol;g.title=item.name;loadMainPreview(g)}
    }
    g.managed=["armed","holding","opening","closing"].includes(plan.state);
    if(g.state!==plan.state){
      g.state=plan.state;
      report(simulated?"模拟数据 · 本地成交":g.managed?"SimNow · 自动管理中，已锁定手动点价":
        plan.state==="review"?"SimNow · 请核对持仓和挂单":"SimNow · 手动点价会发送模拟委托");
    }
    const legs=plan.legs||[];
    const changed=g.books.join()!==legs.join();
    Object.assign(g,{books:legs,legs,entry:plan.entry,exit:plan.exit});
    if(changed)selectBooks();
    if(simulated){g.tape=plan.tape;simulation.controls(g,plan)}
    $("period").value=$("interval").value/60;
    sendPreset();
    $("timing").textContent=(plan.at?plan.at.slice(5)+" 开仓 · ":"")+g.expiry.slice(5)+" 到期";
    $("phaseName").textContent=phases[plan.state]||"等待同步";
    $("phaseName").style.color=plan.state==="review"?"#ffad88":"";
    $("phaseName").title="卖开 C、P 各一手 · 收益按成交合计计算 · 达 10% 回落至 2%、达 30% 回落至 0%、单腿归零、−50% 或 +80% 平仓";
    $("planInfo").textContent=[
      !g.main?"主力期货暂缺":"",
      legs.length?legs.map(shortCode).join(" + "):"暂无符合条件的虚值组合",
      plan.entry?"入场 "+plan.entry.price:"",
      plan.pct!=null?plan.pct.toFixed(2)+"% · 阶段 "+plan.stage:"",
      plan.exit?"出场 "+plan.exit.price:"",plan.reason,plan.note
    ].filter(Boolean).join(" · ");
    const takeover=plan.state==="holding";
    button.hidden=["opening","closing","legacy"].includes(plan.state);
    button.textContent=takeover?"人工接管":plan.enabled?"关闭品种策略":"开启品种策略";
    button.disabled=false;
    button.onclick=()=>{
      const prompt=takeover?"停止本次持仓的自动平仓管理？品种开关保持原设置。":plan.enabled?
        "关闭此品种后续自动开仓？已有委托与持仓不变。":
        "开启 "+g.title+" 的 "+(simulated?"本地模拟":"SimNow")+" 自动双卖，后续月份沿用。"+(plan.at?"本期计划 "+plan.at+"，买一价卖开 C、P 各一手。":"本期不会重复开仓。")+"两腿可能分别成交。确认开启？";
      if(confirm(prompt)){button.disabled=true;refreshPlan(++planVersion,takeover?"takeover":plan.enabled?"stop":"arm")}
    };
  }catch(e){
    if(version!==planVersion)return;
    $("phaseName").textContent="同步失败";
    $("planInfo").textContent=e.message;
    button.hidden=true;
    if(action)report(e.message);
  }finally{
    if(version===planVersion)planTimer=setTimeout(()=>refreshPlan(version),2500);
  }
}
$("period").addEventListener("change",()=>{
  if(current?.series)$("interval").value=+$("period").value*60;
});
$("interval").onchange=()=>{
  $("period").value=$("interval").value/60;
  loadChart();sendPreset();
};
