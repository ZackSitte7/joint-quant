// Adapted from Support and Resistance Levels with Breaks, © LuxAlgo.
// CC BY-NC-SA 4.0: https://creativecommons.org/licenses/by-nc-sa/4.0/
// Source: https://github.com/girishsalaskar/pinescripts/blob/main/Support%20and%20Resistance%20Levels%20with%20Breaks%20%5BLuxAlgo%5D.pine
// This first comparison displays the latest confirmed levels; volume-filtered B markers are not implemented.
function luxSupportLevels(bars){
  const n=15;let high=null,low=null;
  // Original uses pivot[1], so only pivots confirmed before the most recent bar are used.
  for(let i=n;i<bars.length-n-1;i++){
    let h=true,l=true;for(let j=i-n;j<=i+n;j++){if(j===i)continue;if(bars[j].high>bars[i].high)h=false;if(bars[j].low<bars[i].low)l=false;}
    if(h)high=bars[i].high;if(l)low=bars[i].low;
  }
  return [high==null?null:{price:high,name:'Lux 压力'},low==null?null:{price:low,name:'Lux 支撑'}].filter(Boolean);
}

function luxSupportHistory(bars){
  const n=15,segments=[],active={high:null,low:null};
  for(let t=2*n+1;t<bars.length;t++){
    const i=t-n-1;let high=true,low=true;
    for(let j=i-n;j<=i+n;j++){if(j===i)continue;if(bars[j].high>bars[i].high)high=false;if(bars[j].low<bars[i].low)low=false}
    for(const [kind,match,price,name] of [['high',high,bars[i].high,'Lux 压力'],['low',low,bars[i].low,'Lux 支撑']]){
      if(!match||(active[kind]&&active[kind].price===price))continue;
      if(active[kind]){active[kind].end=t;segments.push(active[kind])}
      active[kind]={price,name,start:t,end:bars.length,kind};
    }
  }
  return segments.concat(Object.values(active).filter(Boolean));
}
