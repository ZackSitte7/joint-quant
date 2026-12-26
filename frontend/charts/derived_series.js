// Option time-value and futures-spread series. Historical points use aligned closes, not synthetic OHLC extremes.
(function(root){
  const finite=value=>typeof value==='number'&&Number.isFinite(value);
  function option(symbol){
    const m=symbol.match(/^([A-Z]+)\.([A-Za-z]+\d{3,4})-?([CP])-?(\d+(?:\.\d+)?)$/i);
    if(!m)throw Error('请选择有效的期权合约');
    return {symbol,underlying:m[1]+'.'+m[2],side:m[3].toUpperCase(),strike:Number(m[4]),product:(m[1]+'.'+m[2].replace(/\d+$/,'')).toLowerCase()};
  }
  function definition(mode,legs,ignoreIntrinsic=false,overlay=false){
    if(!['otm','spread'].includes(mode)||legs.some(s=>!s)||(mode==='spread'?legs.length!==2:legs.length<1||legs.length>2))throw Error(mode==='spread'?'请分别选择两个期货合约':'请选择一份或两份期权合约');
    if(legs[0]===legs[1])throw Error('请选择两个不同的合约');
    if(mode==='otm'){
      const options=legs.map(option);
      if(options.length===2&&options[0].product!==options[1].product)throw Error('虚值组合需要相同品种的两份期权');
      return {mode,legs,options,ignoreIntrinsic,overlay:overlay&&options.length===2&&options[0].side!==options[1].side,sources:[...new Set(options.flatMap(o=>ignoreIntrinsic?[o.symbol]:[o.symbol,o.underlying]))]};
    }
    if(legs.some(s=>! /^[A-Z]+\.[A-Za-z]+\d{3,4}$/.test(s)))throw Error('价差只能选择期货合约');
    return {mode,legs,sources:[...legs]};
  }
  function encode(mode,legs,ignoreIntrinsic=false,overlay=false){
    const d=definition(mode,legs,ignoreIntrinsic,overlay);
    return '@'+mode+':'+legs.join('~')+(d.ignoreIntrinsic?'!raw':'')+(d.overlay?'!legs':'');
  }
  function parse(symbol){
    if(!symbol?.startsWith('@'))return null;
    const m=symbol.match(/^@(otm|spread):(.+)$/);
    if(!m)throw Error('计算配置无效');
    const overlay=m[2].endsWith('!legs');
    const legs=overlay?m[2].slice(0,-5):m[2];
    const raw=legs.endsWith('!raw');
    if((raw||overlay)&&m[1]!=='otm')throw Error('计算配置无效');
    return definition(m[1],(raw?legs.slice(0,-4):legs).split('~'),raw,overlay);
  }
  function label(symbol){
    const d=parse(symbol);if(!d)return symbol;
    return (d.mode==='otm'?(d.ignoreIntrinsic?'期权价格（包含实值） · ':'虚值（时间价值） · '):'价差 · ')+d.legs.map(s=>s.split('.')[1]).join(d.overlay?' / ':d.mode==='otm'?' + ':' − ');
  }
  function value(d,prices){
    if(d.sources.some(s=>!finite(prices[s])))return null;
    if(d.mode==='spread')return prices[d.legs[0]]-prices[d.legs[1]];
    return d.options.reduce((sum,o)=>sum+optionValue(d,o,prices),0);
  }
  function optionValue(d,o,prices){
    const intrinsic=d.ignoreIntrinsic?0:Math.max(0,o.side==='C'?prices[o.underlying]-o.strike:o.strike-prices[o.underlying]);
    return prices[o.symbol]-intrinsic;
  }
  function quoteTime(text){
    if(!text)return NaN;
    const iso=text.replace(' ','T');
    return Date.parse(/[Zz]$|[+-]\d\d:\d\d$/.test(iso)?iso:iso+'+08:00')/1000;
  }
  function combine(d,entries,period){
    const lists=d.sources.map(s=>entries[s].bars.filter(b=>finite(b.ts)&&finite(b.close)));
    const bars=[],point=(ts,prices)=>{
      const v=value(d,prices);
      if(v===null)return;
      const bar={ts,open:v,high:v,low:v,close:v,source:'calculated'};
      if(d.overlay){
        for(const o of d.options)bar[o.side]=optionValue(d,o,prices);
        bar.low=Math.min(bar.P,bar.C,v);bar.high=Math.max(bar.P,bar.C,v);
      }
      bars.push(bar);
    };
    if(Number(period)===0){
      // As-of join: use only already-observed snapshots, never a future quote.
      const events=lists.flatMap((rows,i)=>rows.map(b=>({...b,symbol:d.sources[i]}))).sort((a,b)=>a.ts-b.ts);
      const current={};
      for(let i=0;i<events.length;){
        const ts=events[i].ts;
        while(i<events.length&&events[i].ts===ts){const b=events[i++];current[b.symbol]=b}
        if(d.sources.every(s=>current[s]&&ts-current[s].ts<=15))point(ts,Object.fromEntries(d.sources.map(s=>[s,current[s].close])));
      }
    }else{
      const maps=lists.map(rows=>new Map(rows.map(b=>[b.ts,b.close])));
      for(const b of lists[0])if(maps.every(m=>m.has(b.ts)))point(b.ts,Object.fromEntries(d.sources.map((s,i)=>[s,maps[i].get(b.ts)])));
    }
    const quotes=d.sources.map(s=>entries[s].quote||{}),times=quotes.map(q=>quoteTime(q.datetime));
    const aligned=times.every(finite)&&Math.max(...times)-Math.min(...times)<=15;
    const latest=aligned?value(d,Object.fromEntries(d.sources.map((s,i)=>[s,quotes[i].last_price]))):null;
    // A live spread uses simultaneous quotes. Historical joins remain exact.
    if(d.mode==='spread'&&Number(period)>0&&latest!==null){
      const now=Date.now()/1000,seconds=Number(period);
      const stamp=Math.max(...times);
      const recent=times.every(t=>t<=now+2&&now-t<=15);
      const legStarts=lists.map(rows=>rows.at(-1)?.ts);
      const common=legStarts.every(t=>finite(t)&&t===legStarts[0]);
      const start=common&&times.every(t=>t>=legStarts[0]&&t<legStarts[0]+seconds)
        ?legStarts[0]:seconds<=60&&times.every(t=>Math.floor(t/seconds)===Math.floor(stamp/seconds))
        ?Math.floor(stamp/seconds)*seconds:null;
      if(recent&&start!==null&&(!bars.length||start>=bars.at(-1).ts)){
        const live={ts:start,open:latest,high:latest,low:latest,close:latest,source:'live-spread'};
        if(bars.at(-1)?.ts===start)bars[bars.length-1]=live;
        else bars.push(live);
      }
    }
    const ticks=quotes.map(q=>q.price_tick).filter(t=>finite(t)&&t>0);
    return {bars,at:Date.now(),quote:{last_price:latest,datetime:aligned?quotes[times.indexOf(Math.min(...times))].datetime:'',price_tick:ticks.length?Math.min(...ticks):null},note:latest===null?(d.mode==='otm'?(d.ignoreIntrinsic?'等待期权有效且时间接近的报价':'等待期权与标的期货有效且时间接近的报价'):'等待两腿有效且时间接近的报价'):''};
  }
  root.DerivedSeries={definition,encode,parse,label,value,combine,quoteTime};
  if(typeof module!=='undefined')module.exports=root.DerivedSeries;
})(globalThis);
