"use strict";
// A tab-local market. No transport, credentials, or SimNow account data.
class PracticeMarket {
  constructor(symbols, random=Math.random){
    this.random=random;
    this.books={};
    this.orders=[];
    this.trades=[];
    this.positions=[];
    this.events=[];
    this.cash=1000000;
    this.nextId=1;

    this.marginRate=.15;
    symbols.forEach((s,i)=>{
      const last=9850+i*9;
      this.add(s,{price:last,tick:1,multiplier:15});
    });
  }

  add(symbol,{price,tick,multiplier}){
    if(this.books[symbol])return;
    const last=+(Math.max(1,Math.round((price||100*tick)/tick))*tick).toFixed(8);
    const lower=+Math.max(tick,last-1000*tick).toFixed(8);
    this.books[symbol]={last,lower,upper:+(last+1000*tick).toFixed(8),tick,multiplier,status:"quoted",volume:0,tape:[]};
    this.quote(symbol,0);
  }

  quote(symbol,step){
    const b=this.books[symbol];
    const move=(price,n)=>+(price+n*b.tick).toFixed(8);
    b.last=Math.max(b.lower,Math.min(move(b.upper,-5),move(b.last,step)));
    const bid=Math.max(b.lower,move(b.last,step>0?-1:0));
    const levels=sign=>Array.from({length:5},(_,i)=>[
      move(bid,(sign>0?1:0)+sign*i),2+Math.floor(this.random()*24)]).filter(([p])=>p>=b.lower);
    b.bid=levels(-1);
    b.ask=levels(1);
    b.stamp=new Date().toLocaleString("sv-SE",{hour12:false});
    const size=1+Math.floor(this.random()*6);
    b.volume+=size;
    b.tape=[[b.last,size,step>0?"buy":"sell"],...b.tape.slice(0,31)];
  }

  tick(){
    const move=Math.floor(this.random()*3)-1;
    for(const symbol of Object.keys(this.books)){
      this.quote(symbol,this.random()<.7?move:Math.floor(this.random()*3)-1);
    }
    for(const row of this.orders)if(row.status==="3")this.match(row);
  }

  funds(){
    let margin=0,profit=0,frozen_margin=0;
    for(const p of this.positions){
      margin+=p.open_cost*this.marginRate;
      profit+=(this.books[p.symbol].last*p.position*this.books[p.symbol].multiplier-p.open_cost)*(p.direction==="2"?1:-1);
    }
    for(const r of this.orders)if(r.status==="3"&&!r.bucket)
      frozen_margin+=r.price*r.remaining*this.books[r.symbol].multiplier*this.marginRate;
    const balance=this.cash+profit;
    return {balance,profit,margin,frozen_margin,frozen_commission:0,available:balance-margin-frozen_margin};
  }

  report(row,kind,extra={}){
    this.events.push({id:this.nextId++,kind,ref:row.ref,symbol:row.symbol,action:row.action,
      bucket:row.bucket,price:row.price,side:row.side,click_id:row.click_id,ms:0,...extra});
    if(this.events.length>200)this.events.shift();
  }

  holding(symbol,side,closing){
    const direction=(side==="buy")!==closing?"2":"3";
    return this.positions.find(p=>p.symbol===symbol&&p.direction===direction);
  }

  cancel(ref,click_id,silent=false){
    const row=this.orders.find(r=>r.ref===ref&&r.status==="3");
    if(!row)return {error:"该模拟委托已结束"};
    if(row.bucket)this.holding(row.symbol,row.side,true).frozen-=row.remaining;
    row.status="5";
    row.remaining=0;
    this.report(row,"canceled",{click_id,silent});
    return {ref};
  }

  order({symbol,side,price,lots,mode,replace_ref,click_id}){
    const book=this.books[symbol];
    if(!book || !["buy","sell"].includes(side) || !["auto","open","close"].includes(mode) ||
       ![1,2].includes(lots)||!Number.isFinite(price)||Math.abs(price/book.tick-Math.round(price/book.tick))>1e-7||price<book.lower||price>book.upper)
      return {error:"模拟委托参数无效"};
    const active=this.orders.filter(r=>r.symbol===symbol&&r.status==="3");
    const old=active.find(r=>r.side===side);
    if((old?.ref??null)!==replace_ref)return {error:"挂单状态已变化，请重新点价"};
    if(old?.price===price)return {error:"该价位已有同方向委托"};
    if(active.some(r=>r.side!==side&&(side==="buy"?price>=r.price:price<=r.price)))
      return {error:"价格与自己的反向挂单交叉"};
    const opposite=this.holding(symbol,side,true);
    const closing=mode==="close"||(mode==="auto"&&!!opposite);
    if(closing && (!opposite||opposite.position-opposite.frozen+(old?.bucket?old.remaining:0)<lots))
      return {error:"可平手数不足"};
    const released=old&&!old.bucket?old.price*old.remaining*book.multiplier*this.marginRate:0;
    const reservePrice=side==="sell"?Math.max(price,book.bid[0][0]):price;
    if(!closing && reservePrice*lots*book.multiplier*this.marginRate>this.funds().available+released)
      return {error:"本地模拟资金不足"};
    if(old)this.cancel(old.ref,click_id,true);
    const row={ref:"P"+(this.orders.length+1),symbol,side,price,lots,mode,click_id,
      action:side+(closing?"_close":"_open"),bucket:closing?"today":null,remaining:lots,filled:0,status:"3"};
    if(closing)opposite.frozen+=lots;
    this.orders.push(row);
    if(!this.match(row))this.report(row,"working");
    return row;
  }

  match(row){
    const {side,symbol,lots,price,bucket}=row;
    const book=this.books[symbol];
    const buy=side==="buy";
    const execution=buy?book.ask[0][0]:book.bid[0][0];
    if(buy?price<execution:price>execution)return false;
    let p=this.holding(symbol,side,!!bucket);
    if(bucket){
      const basis=p.open_cost*lots/p.position;
      this.cash+=(execution*lots*book.multiplier-basis)*(buy?-1:1);
      p.open_cost-=basis;
      p.position-=lots;
      p.frozen-=lots;
      if(!p.position)this.positions.splice(this.positions.indexOf(p),1);
    }else{
      if(!p){
        p={symbol,direction:buy?"2":"3",bucket:"1",hedge:"1",open_cost:0,position:0,frozen:0};
        this.positions.push(p);
      }
      p.open_cost+=execution*lots*book.multiplier;
      p.position+=lots;
    }
    p.today=p.position;
    Object.assign(row,{filled:lots,remaining:0,status:"0"});
    this.trades.push([symbol,String(this.trades.length+1),buy?"0":"1",bucket?"3":"0",
      execution,lots,book.stamp.slice(11,19)]);
    this.report(row,"filled",{fill_price:execution,lots});
    return true;
  }

  snapshot(){
    const orders=this.orders.map(r=>[r.symbol,"local","local",r.ref,r.status,
      r.side==="buy"?"0":"1",r.bucket?"3":"0",r.price,r.lots,r.filled]);
    return {connected:true,market:"practice",replace_mode:"A",books:this.books,
      account:{funds:[this.funds()],positions:this.positions,orders,trades:this.trades},
      journal:this.orders,events:this.events};
  }
}
