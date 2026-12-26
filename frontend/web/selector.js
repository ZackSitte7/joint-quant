"use strict";
const specs=Object.create(null);
const bare=code=>code.slice(code.indexOf(".")+1);
const categories={
  金属:"au ag cu al zn pb ni sn ss ao ad si lc ps pt pd bc",
  黑色:"rb hc wr i j jm sf sm",
  能源化工:"sc fu lu bu ru nr br l v pp eg eb pg bz ta ma fg sa pf sh px pr pl ur zc",
  农产品:"a b c cs m y p rr jd lh cf sr oi rm ap cj pk so wh pm ri lr jr rs",
  金融:"if ih ic im t tf ts tl",其他:""
};
const exchanges={GFEX:"广期所",INE:"上期能源",SHFE:"上期所",DCE:"大商所",CZCE:"郑商所",CFFEX:"中金所"};
const validCode=/^(SHFE|INE|DCE|CZCE|CFFEX|GFEX)\.[A-Za-z]+\d{3,4}(-?[CP]-?\d+(\.\d+)?)?$/;
async function catalog(path){
  const res=await fetch("/api/catalog/"+path);
  const data=await res.json();
  if(!res.ok)throw Error(data.error);
  return data;
}

function initWorkspace(){
  const key="quant.layout.v1."+(practice?"practice":"simnow");
  const grid=$("ladders"),modal=$("picker"),body=$("catalog-body");
  let slots=symbols.slice(),width=0,origin=-1,drag=null;
  for(const [i,s] of symbols.entries())
    specs[s]={symbol:"SHFE."+s,product:"白银",price:9850+9*i,tick:1,multiplier:15};
  try{
    const saved=JSON.parse(localStorage.getItem(key));
    if(saved&&Array.isArray(saved.slots)&&saved.slots.length<=40){
      const restored=saved.slots.map(x=>{
        if(!x)return null;
        if(!validCode.test(x.symbol)||!(x.tick>0&&x.multiplier>0))throw Error();
        const s=bare(x.symbol);
        specs[s]=x;
        return s;
      });
      slots=restored;
      width=Number(saved.width)||0;
    }
  }catch{}
  let products=[],rows=[],month="",category="金属",seq=0,loading=false;
  const picks=new Map();
  const space=()=>slots.length-symbols.length;
  const hint=text=>$(modal.open?"hint":"message").textContent=text;
  const room=()=>Math.max(136,grid.clientWidth-6);
  const capacity=()=>Math.min(40,Math.max(1,Math.floor(room()/((width||Math.max(136,Math.min(170,room()/7-4)))+4)+.0001)));
  function counts(){
    $("space").textContent="已选 "+picks.size+" · 剩余 "+space()+" 格";
    for(const id of ["width-tools","picker-width","menu-width"]){
      $(id).innerHTML='<button data-step="1" title="减小所有列宽">−</button> 列宽 '+Math.max(132,Math.round(room()/slots.length-4))+' <button data-step="-1" title="增加所有列宽">＋</button> · '+space()+' 空格';
    }
  }
  async function watch(){
    if(practice||!symbols.length)return;
    try{
      const r=await fetch("/api/watch",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(symbols.map(s=>specs[s].symbol))});
      const data=await r.json();
      if(data.missing?.length)$("message").textContent="未上市或已到期 "+data.missing.join("、");
      if(!r.ok&&r.status===503)setTimeout(watch,5000);
    }catch{}
  }
  function layout(){
    pressed=false;
    target=null;
    const used=slots.filter(Boolean);
    const n=Math.max(capacity(),used.length);
    if(slots.slice(n).some(Boolean))slots=used.slice();
    while(slots.length<n)slots.push(null);
    slots.length=n;
    symbols.splice(0,symbols.length,...used);
    grid.style.gridTemplateColumns="repeat("+n+",minmax(132px,1fr))";
    grid.replaceChildren();
    ladderCache.clear();
    if(practice){
      for(const s of Object.keys(practice.books))if(!used.includes(s))delete practice.books[s];
      for(const s of used)practice.add(s,specs[s]);
      refreshPractice();
    }else watch();
    render();
    slots.forEach((s,i)=>{
      let node;
      if(s)node=ladderCache.get(s).node;
      else{
        node=document.createElement("button");
        node.className="vacant";
        node.textContent="＋ 品种";
        grid.append(node);
      }
      node.dataset.slot=i;
      node.style.order=i;
    });
    counts();
    try{localStorage.setItem(key,JSON.stringify({width,slots:slots.map(s=>s?specs[s]:null)}));}catch{}
  }
  for(const id of ["width-tools","picker-width","menu-width"])$(id).onclick=e=>{
    if(!e.target.dataset.step)return;
    const n=slots.length+Number(e.target.dataset.step);
    if(n<1||n<symbols.length)return hint("格子不够，请先移除订单流再加宽");
    if(n>40||room()/n<136)return hint("已达到最小列宽");
    width=room()/n-4;
    layout();
    if(modal.open)choices();
    else hint("已统一调整列宽，剩余 "+space()+" 格");
  };
  grid.addEventListener("click",e=>{
    const s=e.target.dataset.remove;
    if(e.target.matches(".vacant"))return open(Number(e.target.dataset.slot));
    if(!s)return;
    if(busy.has(s)||pendingCells.has(s)||currentOrders().some(r=>r.symbol===s)||
       state.account.positions?.some(r=>r.symbol===s&&r.position>0))return hint(s+" 有持仓或委托，暂不能移除");
    slots[slots.indexOf(s)]=null;
    if(practice)delete practice.books[s];
    views.delete(s);
    layout();
  });
  grid.ondragstart=e=>{
    if(!e.target.closest(".instrument"))return;
    drag=e.target.closest("[data-slot]").dataset.slot;
    e.dataTransfer.setData("text/plain",slots[drag]);
  };
  grid.ondragover=e=>{if(drag!==null)e.preventDefault();};
  grid.ondrop=e=>{
    const to=e.target.closest("[data-slot]")?.dataset.slot;
    if(drag===null||to==null)return;
    e.preventDefault();
    [slots[to],slots[drag]]=[slots[drag],slots[to]];
    drag=null;
    layout();
  };
  grid.ondragend=()=>{drag=null;};
  new ResizeObserver(()=>{
    if(Math.max(capacity(),symbols.length)!==slots.length)layout();
    else counts();
  }).observe(grid);
  if(!practice)setInterval(watch,45000);

  function group(item){
    return Object.keys(categories).find(k=>categories[k].split(" ").includes(item.code.toLowerCase()))||"其他";
  }
  const tickValues=new Map();
  async function fillTickValues(){
    const labels=[...body.querySelectorAll("[data-tick]")];
    const missing=labels.map(el=>el.dataset.tick).filter(s=>!tickValues.has(s));
    const paint=()=>{
      for(const label of labels){
        const value=tickValues.get(label.dataset.tick);
        if(value>0)label.textContent=Number(value.toFixed(4))+"元";
      }
    };
    paint();
    for(let i=0;i<missing.length;i+=40){
      if(!modal.open||!labels[0].isConnected)return;
      const params=new URLSearchParams();
      for(const symbol of missing.slice(i,i+40))params.append("symbol",symbol);
      try{
        const {specs}=await catalog("specs?"+params);
        for(const [symbol,spec] of Object.entries(specs))
          tickValues.set(symbol,Number(spec.tick_value)||spec.price_tick*spec.volume_multiple);
        paint();
      }catch{/* Keep unknown values blank until the next category visit. */}
    }
  }
  function showProducts(filter=""){
    seq++;
    rows=[];
    $("back").hidden=true;
    $("categories").innerHTML=Object.keys(categories).map(k=>'<button data-category="'+k+'" class="'+(!filter&&category===k?"active":"")+'">'+k+' '+products.filter(p=>group(p)===k).length+'</button>').join("");
    const list=products.filter(p=>filter?(p.code+" "+p.name+" "+p.symbol).toLowerCase().includes(filter):group(p)===category);
    body.innerHTML=Object.entries(exchanges).map(([code,name])=>{
      const items=list.filter(p=>p.exchange===code);
      return items.length?'<h3>'+name+' <small>'+code+'</small></h3><div class="products">'+items.map(p=>'<button data-code="'+esc(p.code)+'"><b>'+esc(p.name)+'</b><small>'+esc(bare(p.symbol))+' <span data-tick="'+esc(p.symbol)+'" title="每手价格变动一格的金额">—</span></small></button>').join("")+'</div>':"";
    }).join("")||"未找到品种";
    body.scrollTop=0;
    fillTickValues();
  }
  $("categories").onclick=e=>{
    if(!e.target.dataset.category)return;
    category=e.target.dataset.category;
    $("query").value="";
    showProducts();
  };
  function choices(){
    counts();
    $("choice").innerHTML=[...picks.keys()].map(s=>'<button data-clear="'+esc(s)+'">'+esc(bare(s))+' ×</button>').join("");
    if(picks.size>space())hint("格子不够，还缺 "+(picks.size-space())+" 格，请减小列宽或取消部分选择");
    else hint("Ctrl + 点击多选 · 点击期货切换月份 · Enter 完成");
  }
  function draw(){
    if(!rows.length)return;
    const byVolume=(a,b)=>(b.volume||0)-(a.volume||0)||a.symbol.localeCompare(b.symbol,"en",{numeric:true});
    for(const kind of ["F","C","P"]){
      const input=$("filter-"+kind),q=input.value.trim().toLowerCase();
      let items=rows.filter(r=>(kind==="F"?r.kind==="future":r.option_type===kind&&(!month||r.underlying===month))
        &&(!q||bare(r.symbol).toLowerCase().includes(q)||String(r.strike??"")===q)).sort(byVolume);
      if(q&&kind!=="F"){
        const exact=items.filter(r=>String(r.strike)===q);
        if(exact.length)items=exact;
      }
      $("list-"+kind).innerHTML=items.map(r=>'<button data-contract="'+r.symbol+'" class="'+(picks.has(r.symbol)?"active":month===r.symbol?"underlying":"")+'" '+(symbols.includes(bare(r.symbol))&&kind!=="F"?"disabled":"")+'>'+bare(r.symbol)+'<small>'+(symbols.includes(bare(r.symbol))?"已在盘口 · ":"")+'量 '+(r.volume??"—")+'</small></button>').join("")||'<small>暂无匹配合约</small>';
    }
    $("months").textContent=month?bare(month)+" · 查看全部月份":"全部月份";
  }
  async function volumes(symbol,paint=true){
    const id=seq;
    if(!symbol)return;
    try{
      const {quotes}=await catalog("volume?symbol="+encodeURIComponent(symbol));
      if(id!==seq)return;
      for(const r of rows){
        const q=quotes[r.symbol];
        if(q?.price>0)r.price=q.price;
        if(q?.volume!=null)r.volume=q.volume;
      }
      if(paint)draw();
    }catch{/* No quotes: keep listed options and calendar order. */}
  }
  async function chooseProduct(p,query=""){
    const id=++seq;
    $("query").value=p.code;
    $("back").hidden=false;
    $("categories").textContent=p.name+" · "+p.exchange+" · 按成交量排序，无量按合约排列";
    rows=[];
    body.textContent="正在读取合约…";
    try{
      const data=await catalog("contracts?code="+p.code);
      if(id!==seq)return;
      rows=data.items.filter(r=>validCode.test(r.symbol)).map(r=>({...r,product:p.name}));
      if(!rows.length){body.textContent="暂无在市合约";return;}
      const match=rows.find(r=>bare(r.symbol).toLowerCase()===query);
      month=match?.underlying||match?.symbol||p.symbol;
      if(!rows.some(r=>r.symbol===month))month=rows.find(r=>r.kind==="future")?.symbol||"";
      body.innerHTML='<button id="months"></button><div class="columns">'+["F","C","P"].map((k,i)=>'<div><b>'+["期货","看涨 C","看跌 P"][i]+'</b><input id="filter-'+k+'" placeholder="'+(i?"行权价或代码":"月份或代码")+'"><div class="contracts" id="list-'+k+'"></div></div>').join("")+'</div>';
      $("months").onclick=async()=>{
        if(!month)return;
        const previous=month;
        month="";
        draw();
        const months=new Set(rows.map(r=>r.underlying).filter(x=>x&&x!==previous));
        for(const code of months){
          if(id!==seq||month||!modal.open)return;
          await volumes(code,false);
        }
        if(id===seq&&!month)draw();
      };
      if(match)$("filter-"+(match.option_type||"F")).value=bare(match.symbol);
      if(data.cached)$("categories").textContent+=" · 缓存目录";
      draw();
      volumes(month);
    }catch(e){if(id===seq)body.textContent=e.message;}
  }
  body.oninput=e=>{draw();e.target.nextElementSibling.scrollTop=0;};
  body.onclick=e=>{
    const button=e.target.closest("button");
    if(!button)return;
    const {code,contract}=button.dataset;
    if(code)return chooseProduct(products.find(p=>p.code===code));
    if(!contract)return;
    const r=rows.find(x=>x.symbol===contract);
    if(r.kind==="future"){
      month=contract;
      for(const k of ["C","P"])$("list-"+k).scrollTop=0;
      volumes(month);
    }
    if(!symbols.includes(bare(contract))){
      const had=picks.has(contract);
      if(!e.ctrlKey&&!e.metaKey)picks.clear();
      if(had)picks.delete(contract);
      else picks.set(contract,r);
    }
    choices();
    draw();
  };
  $("choice").onclick=e=>{picks.delete(e.target.dataset.clear);choices();draw();};
  $("back").onclick=()=>{$("query").value="";showProducts();};
  $("search").onclick=()=>{
    const q=$("query").value.trim().toLowerCase().replace(/^[a-z]+\.(?=[a-z])/,"");
    const p=products.find(x=>x.code.toLowerCase()===q.replace(/\d.*$/,"")||x.name===q);
    if(p)chooseProduct(p,q);
    else showProducts(q);
  };
  async function open(i=-1){
    origin=i;
    modal.showModal();
    picks.clear();
    choices();
    $("query").value="";
    $("query").focus({preventScroll:true});
    body.textContent="正在读取品种…";
    const id=++seq;
    try{
      const data=await catalog("products");
      if(id!==seq)return;
      products=data.items;
      showProducts();
      if(data.cached)hint("5351 暂不可用，正在使用缓存目录");
    }catch(e){if(id===seq)body.textContent=e.message;}
  }
  $("pick").onclick=()=>open();
  $("dismiss").onclick=()=>modal.close();
  modal.onclose=()=>{seq++;};
  window.addEventListener("keydown",e=>{
    if(!modal.open||loading||e.key!=="Enter"||e.isComposing||e.repeat)return;
    e.preventDefault();
    if(e.target===$("query")&&$("query").value.trim()&&!picks.size)$("search").click();
    else $("done").click();
  });
  $("done").onclick=async()=>{
    if(loading)return;
    if(!picks.size)return modal.close();
    if(picks.size>space())return choices();
    const chosen=[...picks.values()],params=new URLSearchParams();
    chosen.forEach(r=>params.append("symbol",r.symbol));
    loading=true;
    modal.inert=true;
    hint("正在核对最小价位和合约乘数…");
    try{
      const result=await catalog("specs?"+params);
      if(!modal.open)return;
      if(chosen.length>space())return choices();
      for(const r of chosen){
        const s=bare(r.symbol),meta=result.specs[r.symbol];
        specs[s]={symbol:r.symbol,product:r.product,tick:meta.price_tick,multiplier:meta.volume_multiple,
          price:r.price>0?r.price:r.kind==="option"?100*meta.price_tick:r.product==="白银"?9850:1000*meta.price_tick};
        slots[slots[origin]===null?origin:slots.indexOf(null)]=s;
      }
      layout();
      modal.close();
    }catch(e){hint(e.message);}
    finally{loading=false;modal.inert=false;}
  };
  layout();
}
