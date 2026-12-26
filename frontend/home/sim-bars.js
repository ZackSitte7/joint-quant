// Apply one common, synchronized silver session to all three legs.
const replayDay=silverSessions.at(-1);
function minuteOffset(i){
  return 60*(i+(i>=75?15:0)+(i>=135?120:0));
}
function simBars(tape,symbol,period){
  const future=symbol===tape.main;
  const field=future?3:/C-?\d+(?:\.\d+)?$/.test(symbol)?5:6;
  const scale=(tape.base[symbol]??100)/replayDay[0][field];
  const rows=new Map();
  const tick=tape.ticks[symbol];
  const rounded=x=>+(Math.round(x/tick)*tick).toFixed(6);
  function append(ts,src,override){
    const t=Math.floor(ts/period)*period;
    const close=rounded(override??src[field]*scale);
    const open=future?rounded(src[0]*scale):close;
    const high=future?rounded(src[1]*scale):close;
    const low=future?rounded(src[2]*scale):close;
    const row=rows.get(t)||{ts:t,open,high,low,volume:0};
    row.high=Math.max(row.high,high,close);row.low=Math.min(row.low,low,close);
    row.close=close;row.volume+=src[4];rows.set(t,row);
  }
  let index=silverSessions.length-2;
  for(let i=1;i<=6&&index>=0;i++){
    const start=tape.open-i*86400;
    const date=new Date((start+28800)*1000);
    if([0,6].includes(date.getUTCDay())||tape.closed.includes(date.toISOString().slice(0,10)))continue;
    silverSessions[index--].forEach((src,j)=>append(start+minuteOffset(j),src));
  }
  tape.points.forEach((point,j)=>append(point.ts,replayDay[j],point.values[symbol]));
  const bars=[...rows.values()].sort((a,b)=>a.ts-b.ts),last=bars.at(-1);
  return {ok:true,bars,quote:{last_price:last?.close,price_tick:tick,datetime:new Date(last.ts*1000).toISOString()},history_status:"模拟数据"};
}
