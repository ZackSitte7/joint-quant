// Adapted from Support Resistance - Dynamic v2, © LonesomeTheBlue.
// Mozilla Public License 2.0: https://mozilla.org/MPL/2.0/
// Source: https://github.com/KrustyHack/tradingview-scripts/blob/main/Support-Resistance-Dynamic-v2.pscript
// Defaults: pivot 10/10, latest 20 pivots, 300-bar width 10%, minimum 2, maximum 5.
function dynamicSupportLevels(bars){
  const n=10, pivots=[], times=[];
  for(let i=n;i<bars.length-n;i++){
    let high=true,low=true;for(let j=i-n;j<=i+n;j++){if(j===i)continue;if(bars[j].high>bars[i].high)high=false;if(bars[j].low<bars[i].low)low=false;}
    if(high||low){pivots.unshift(high?bars[i].high:bars[i].low);times.unshift(bars[i].ts)}
    if(pivots.length>20){pivots.pop();times.pop()}
  }
  if(!pivots.length)return [];
  const window=bars.slice(-300),width=(Math.max(...window.map(b=>b.high))-Math.min(...window.map(b=>b.low)))*.1;
  const zones=[];
  for(const pivot of pivots){let lo=pivot,hi=pivot,strength=0;
    for(const x of pivots){const w=x<=lo?hi-x:x-lo;if(w<=width){if(x<=lo)lo=x;else hi=x;strength++;}}
    const overlap=zones.findIndex(z=>(z.hi>=lo&&z.hi<=hi)||(z.lo>=lo&&z.lo<=hi));
    if(overlap>=0){if(strength>=zones[overlap].strength)zones.splice(overlap,1);else continue;}
    if(strength>=2){zones.push({lo,hi,strength});zones.sort((a,b)=>b.strength-a.strength);zones.splice(5);}
  }
  return zones.map(z=>({anchor:times[pivots.findLastIndex(x=>x>=z.lo&&x<=z.hi)],price:(z.hi+z.lo)/2,name:'Dynamic ×'+z.strength}));
}

// Reconstruct each zone only with pivots confirmed by that time.
function dynamicSupportHistory(bars){
  const n=10,pivots=[],segments=[],active=new Map();
  for(let t=2*n;t<bars.length;t++){
    const i=t-n;let high=true,low=true;
    for(let j=i-n;j<=t;j++){if(j===i)continue;if(bars[j].high>bars[i].high)high=false;if(bars[j].low<bars[i].low)low=false;}
    if(!high&&!low)continue;
    pivots.unshift(high?bars[i].high:bars[i].low);if(pivots.length>20)pivots.pop();
    let highest=-Infinity,lowest=Infinity;for(let j=Math.max(0,t-299);j<=t;j++){highest=Math.max(highest,bars[j].high);lowest=Math.min(lowest,bars[j].low)}
    const width=(highest-lowest)*.1,zones=[];
    for(const pivot of pivots){let lo=pivot,hi=pivot,strength=0;
      for(const x of pivots){const w=x<=lo?hi-x:x-lo;if(w<=width){if(x<=lo)lo=x;else hi=x;strength++}}
      const overlap=zones.findIndex(z=>(z.hi>=lo&&z.hi<=hi)||(z.lo>=lo&&z.lo<=hi));
      if(overlap>=0){if(strength>=zones[overlap].strength)zones.splice(overlap,1);else continue}
      if(strength>=2){zones.push({lo,hi,strength});zones.sort((a,b)=>b.strength-a.strength);zones.splice(5)}
    }
    const next=new Map(zones.map(z=>{const price=(z.hi+z.lo)/2;return [String(price),{price,name:'Dynamic ×'+z.strength}]}));
    for(const [key,seg] of active)if(!next.has(key)){seg.end=t;segments.push(seg);active.delete(key)}
    for(const [key,z] of next){if(!active.has(key))active.set(key,{...z,kind:z.price>=bars[t].close?'high':'low',start:t,end:bars.length});else active.get(key).name=z.name}
  }
  return segments.concat([...active.values()]);
}
