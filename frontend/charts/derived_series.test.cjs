const test=require('node:test'),assert=require('node:assert/strict');
const D=require('./derived_series.js');
const def=(mode,a,b)=>D.parse(D.encode(mode,[a,b]));
const point=(ts,close)=>({ts,close});
const entry=(bars,last_price=6000,datetime='2026-11-27 14:00:00')=>({bars,quote:{last_price,datetime,price_tick:1}});
test('P9000 premium 200 with futures 9500 contributes time value 200',()=>{
  const d=def('otm','SHFE.ag2701P9000','SHFE.ag2701C10000');
  assert.equal(D.value(d,{'SHFE.ag2701':9500,'SHFE.ag2701P9000':200,'SHFE.ag2701C10000':150}),350);
});
test('ITM calls and puts subtract intrinsic value; P+P and C+C are supported',()=>{
  assert.equal(D.value(def('otm','SHFE.au2612P5000','SHFE.au2612P7000'),{'SHFE.au2612':6000,'SHFE.au2612P5000':100,'SHFE.au2612P7000':1200}),300);
  assert.equal(D.value(def('otm','SHFE.au2612C5000','SHFE.au2612C7000'),{'SHFE.au2612':6000,'SHFE.au2612C5000':1300,'SHFE.au2612C7000':200}),500);
  assert.equal(D.value(def('otm','DCE.m2701-C-6000','DCE.m2701-P-6000'),{'DCE.m2701':6000,'DCE.m2701-C-6000':50,'DCE.m2701-P-6000':70}),120);
});
test('each option uses its own underlying; missing premium or future never becomes zero',()=>{
  const d=def('otm','SHFE.au2612P6000','SHFE.au2702C6000');
  const prices={'SHFE.au2612':5800,'SHFE.au2702':6100,'SHFE.au2612P6000':250,'SHFE.au2702C6000':180};
  assert.equal(D.value(d,prices),130);
  for(const source of d.sources)assert.equal(D.value(d,{...prices,[source]:null}),null);
});
test('spread direction and negative values are retained',()=>{
  const d=def('spread','SHFE.au2612','SHFE.au2702');
  assert.equal(D.value(d,{'SHFE.au2612':5900,'SHFE.au2702':6000}),-100);
  assert.equal(D.value(def('spread',...d.legs.toReversed()),{'SHFE.au2612':5900,'SHFE.au2702':6000}),100);
});
test('invalid legs, duplicates, mixed option products and options in spread are rejected',()=>{
  for(const [m,a,b] of [['otm','SHFE.au2612P6000','SHFE.ag2612C6000'],['spread','SHFE.au2612','SHFE.au2612'],['spread','SHFE.au2612P6000','SHFE.au2702'],['otm','','SHFE.au2612C6000']])assert.throws(()=>def(m,a,b));
});
test('history joins exact period timestamps and never combines unrelated extrema',()=>{
  const d=def('spread','SHFE.au2612','SHFE.au2702');
  const result=D.combine(d,{'SHFE.au2612':entry([point(60,5900),point(120,5800),point(180,6100)]),'SHFE.au2702':entry([point(60,6000),point(180,6000),point(240,6200)])},60);
  assert.deepEqual(result.bars.map(b=>[b.ts,b.close]),[[60,-100],[180,100]]);
  assert(result.bars.every(b=>b.high===b.close&&b.low===b.close&&b.open===b.close&&b.volume===undefined));
});
test('history requires both option prices and the shared future at the same timestamp',()=>{
  const d=def('otm','SHFE.ag2701P9000','SHFE.ag2701C10000');
  assert.equal(d.sources.length,3);
  const entries={'SHFE.ag2701':entry([point(60,9500),point(120,9600),point(180,9700)]),'SHFE.ag2701P9000':entry([point(60,200),point(120,180),point(180,150)]),'SHFE.ag2701C10000':entry([point(60,100),point(180,200)])};
  assert.deepEqual(D.combine(d,entries,60).bars.map(b=>[b.ts,b.close]),[[60,300],[180,350]]);
});
test('zero and negative observed time values are not silently clamped',()=>{
  const d=def('otm','SHFE.ag2701P9000','SHFE.ag2701C10000');
  const prices={'SHFE.ag2701':11000,'SHFE.ag2701P9000':0,'SHFE.ag2701C10000':1000};
  assert.equal(D.value(d,prices),0);
  assert.equal(D.value(d,{...prices,'SHFE.ag2701C10000':990}),-10);
});
test('tick join has no lookahead, expires old legs and updates once per timestamp',()=>{
  const d=def('spread','SHFE.au2612','SHFE.au2702');
  const result=D.combine(d,{'SHFE.au2612':entry([point(1,100),point(4,101),point(30,103)]),'SHFE.au2702':entry([point(2,99),point(4,98),point(40,101)])},0);
  assert.deepEqual(result.bars.map(b=>[b.ts,b.close]),[[2,1],[4,3],[40,2]]);
});
test('latest quotes require valid prices and near timestamps, preserving stale history',()=>{
  const d=def('spread','SHFE.au2612','SHFE.au2702');
  const entries={'SHFE.au2612':entry([point(60,100)],100),'SHFE.au2702':entry([point(60,101)],101,'2026-11-27 14:00:30')};
  assert.equal(D.combine(d,entries,60).quote.last_price,null);
  entries['SHFE.au2702'].quote.datetime='2026-11-27 14:00:10';
  assert.equal(D.combine(d,entries,60).quote.last_price,-1);
  entries['SHFE.au2702'].quote.last_price=null;
  assert.equal(D.combine(d,entries,60).quote.last_price,null);
  assert.equal(D.combine(d,entries,60).bars.length,1);
});

test('C10000 + P9000 history changes with option premiums even inside the strike interval',()=>{
  const d=def('otm','SHFE.ag2701C10000','SHFE.ag2701P9000');
  const data=D.combine(d,{'SHFE.ag2701':entry([point(60,9563),point(120,9750)]),'SHFE.ag2701C10000':entry([point(60,150),point(120,230)]),'SHFE.ag2701P9000':entry([point(60,200),point(120,160)])},60);
  assert.deepEqual(data.bars.map(b=>b.close),[350,390]);
});

test('one option supports time value and ignoring intrinsic independently',()=>{
  const single=['SHFE.ag2701C10000'];
  const normal=D.parse(D.encode('otm',single)),raw=D.parse(D.encode('otm',single,true));
  assert.equal(D.value(normal,{'SHFE.ag2701C10000':850,'SHFE.ag2701':10300}),550);
  assert.equal(D.value(raw,{'SHFE.ag2701C10000':850}),850);
  assert.deepEqual(raw.sources,single);
  assert.equal(D.value(raw,{'SHFE.ag2701C10000':null}),null);
  assert.match(D.label(D.encode('otm',single,true)),/包含实值/);
});
test('raw two-option history combines premiums without underlying and preserves historical time alignment',()=>{
  const d=D.parse(D.encode('otm',['SHFE.ag2701C10000','SHFE.ag2701P9000'],true));
  const entries={'SHFE.ag2701C10000':entry([point(60,800),point(120,850)]),'SHFE.ag2701P9000':entry([point(60,200),point(120,210)])};
  assert.deepEqual(D.combine(d,entries,60).bars.map(b=>b.close),[1000,1060]);
  assert.throws(()=>D.encode('spread',['SHFE.ag2701']));
});

test('cross-product and cross-exchange futures spreads retain both legs',()=>{
  const d=def('spread','SHFE.bu2701','DCE.m2701');
  assert.deepEqual(d.sources,['SHFE.bu2701','DCE.m2701']);
  assert.equal(D.value(d,{'SHFE.bu2701':3800,'DCE.m2701':3200}),600);
});

test('LC minute spread updates from both quotes before aligned history is ready',()=>{
  const d=def('spread','GFEX.lc2705','GFEX.lc2701');
  const ts=Date.UTC(2026,11,11,6,30)/1000;
  const entries=Object.fromEntries(d.sources.map((s,i)=>[s,entry([],i?85000:83000,'2026-12-11 14:30:05')]));
  const clock=Date.now;
  try{
    Date.now=()=>(ts+6)*1000;
    assert.deepEqual(D.combine(d,entries,60).bars.map(b=>[b.ts,b.close]),[[ts,-2000]]);
    for(const s of d.sources)entries[s].bars=[point(ts,100)];
    entries[d.sources[0]].quote.last_price=83020;
    assert.deepEqual(D.combine(d,entries,60).bars.map(b=>[b.ts,b.close]),[[ts,-1980]]);
    Date.now=()=>(ts+40)*1000;
    assert.equal(D.combine(d,entries,60).bars[0].close,0);
  }finally{Date.now=clock}
});
