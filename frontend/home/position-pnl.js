// Gross unrealized CNY at the last trade, including both today and previous positions.
function positionPnl(positions,symbol,book){
  const rows=positions.filter(p=>p.symbol===symbol&&p.position>0);
  if(!rows.length)return {text:"—",tone:"flat",summary:"未持仓"};
  const lots=rows.reduce((n,r)=>n+r.position,0);
  const dir=rows.every(r=>r.direction===rows[0].direction)?(rows[0].direction==="2"?"多":"空"):"双向";
  const mult=book?.multiplier;
  const known=mult>0&&rows.every(r=>Number.isFinite(r.open_cost)&&r.open_cost>0);
  const avg=known&&dir!=="双向"?rows.reduce((n,r)=>n+r.open_cost,0)/(lots*mult):null;
  const summary=dir+lots+(avg==null?"":" @"+Number(avg.toFixed(4)));
  if(!known||!Number.isFinite(book.last)||book.valid_last===false||
     (book.last===0&&book.valid_last!==true))return {text:"—",tone:"flat",summary};
  const pnl=rows.reduce((n,r)=>n+(r.direction==="2"?1:-1)*(book.last*r.position*mult-r.open_cost),0);
  const value=Number(pnl.toFixed(2));
  return {summary,text:(value>0?"+":"")+value.toFixed(2),tone:value>0?"gain":value<0?"loss":"flat"};
}
