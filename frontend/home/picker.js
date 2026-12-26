function setupPicker(){
  const modal=$("instrumentDialog"),list=$("productList"),choices=$("contractChoices");
  let generation=0;
  function button(text,fn){
    const el=document.createElement("button");
    el.textContent=text;el.onclick=fn;
    return el;
  }
  function search(){
    generation++;
    const q=$("lookup").value.trim().toLowerCase();
    choices.replaceChildren();$("series").replaceChildren();
    list.replaceChildren(...mains.filter(p=>(p.name+" "+p.code+" "+p.symbol).toLowerCase().includes(q))
      .map(p=>button(p.name+" "+p.code,()=>select(p))));
  }
  async function load(){
    try{
      mains=(await api("catalog/products")).items;
      search();
      if(chains.length&&!prepared)calendar(day);
    }catch{list.textContent="品种目录未连接，请检查 5351 服务";}
  }
  $("lookup").oninput=search;
  if($("instruments"))$("instruments").onclick=()=>{
    modal.showModal();$("lookup").value="";$("lookup").focus();
    mains.length?search():load();
  };
  function open(c){
    modal.close();
    if(prepared)closeDesk();
    if(c.expiry){
      offset=(+c.expiry.slice(0,4)-base.getFullYear())*12+Number(c.expiry.slice(5,7))-1-base.getMonth();
      calendar(+c.expiry.slice(-2));
    }
    const i=contracts.push(c)-1;
    openChart(i);
    contracts.pop();
    go(2);
  }
  async function select(p){
    const id=++generation;
    list.textContent=p.name+" · "+p.exchange;
    $("series").textContent="读取合约中…";
    try{
      const {items}=await api("catalog/contracts?code="+p.code);
      if(id!==generation)return;
      const futures=items.filter(r=>r.kind==="future");
      const code=r=>shortCode(r.symbol);
      function selectMonth(f){
        const other=futures[futures.indexOf(f)+1]||futures[futures.indexOf(f)-1];
        const options=items.filter(o=>o.underlying===f.symbol);
        const section=$("series");
        section.replaceChildren(...futures.map(x=>{
          const b=button(code(x),()=>selectMonth(x));b.classList.toggle("selected",x===f);return b;
        }));
        const first=button("期货 · "+code(f),()=>open({full:f.symbol,symbol:code(f),title:p.name,future:true,
          books:[f.symbol,other?.symbol].filter(Boolean),price:null,strike:0}));
        choices.replaceChildren(first);
        for(const kind of ["C","P"]){
          const column=document.createElement("div"),input=document.createElement("input"),rows=document.createElement("div");
          input.placeholder=(kind==="C"?"看涨 C":"看跌 P")+" · 行权价";
          function drawOptions(){
            const q=input.value.trim();
            let filtered=options.filter(x=>x.option_type===kind&&code(x).toLowerCase().includes(q.toLowerCase()));
            const exact=filtered.filter(x=>String(x.strike)===q);
            if(exact.length)filtered=exact;
            rows.replaceChildren(...filtered.sort((a,b)=>(b.volume||0)-(a.volume||0)||a.strike-b.strike).map(o=>
              button(code(o)+" · "+(o.volume??"—"),()=>open(makeContract({series:f.symbol,underlying:f.symbol,
                expiry:chains.find(g=>g.series===f.symbol)?.expiry},[o.symbol,kind,o.strike])))));
            if(!filtered.length)rows.textContent="暂无匹配合约";
          }
          input.oninput=drawOptions;column.append(input,rows);choices.append(column);drawOptions();
        }
        api("catalog/volume?symbol="+f.symbol).then(({quotes})=>{
          if(!first.isConnected)return;
          options.forEach(o=>o.volume=quotes[o.symbol]?.volume??o.volume);
          choices.querySelectorAll("input").forEach(input=>input.oninput());
        }).catch(()=>{});
      }
      if(futures.length)selectMonth(futures.find(x=>x.symbol===p.symbol)||futures[0]);
      else $("series").textContent="无在市月份";
    }catch(e){if(id===generation)$("series").textContent=e.message;}
  }
  load();
}
