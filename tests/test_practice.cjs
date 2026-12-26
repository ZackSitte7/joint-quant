"use strict";
// Run with node --test test_practice.cjs. No network or trading session.
const test=require("node:test"), assert=require("node:assert/strict");
const code=require("node:fs").readFileSync(__dirname+"/../frontend/web/practice.js","utf8");
const PracticeMarket=new Function(code+";return PracticeMarket")();
const create=()=>new PracticeMarket(["ag2701"],()=>.5);
const send=(market,side,price,mode="auto",lots=1,replace_ref=null)=>
  market.order({symbol:"ag2701",side,price,mode,lots,replace_ref,click_id:"test"});
test("rest, replace, release cash and fill on a later tick",()=>{
  const m=create();
  const first=send(m,"buy",9840);
  assert.equal(m.funds().frozen_margin,9840*15*.15);
  const second=send(m,"buy",9849,"auto",1,first.ref);
  assert.equal(first.status,"5");
  assert.equal(m.funds().frozen_margin,9849*15*.15);
  m.quote("ag2701",-2);
  m.tick();
  assert.equal(second.status,"0");
  assert.equal(m.funds().frozen_margin,0);
  assert.equal(m.positions[0].position,1);
  assert.equal(m.trades.length,1);
});
test("reserve close, cancel, then close and realize profit",()=>{
  const m=create();
  assert.ok(send(m,"sell",9850,"close").error);
  send(m,"buy",9852,"open",2);
  const pending=send(m,"sell",9860,"close",2);
  assert.equal(m.positions[0].frozen,2);
  m.cancel(pending.ref,"cancel");
  assert.equal(m.positions[0].frozen,0);
  m.quote("ag2701",5);
  assert.equal(send(m,"sell",9840,"auto",2).action,"sell_close");
  assert.equal(m.positions.length,0);
  assert.equal(m.cash,1000000+(9854-9851)*30);
  assert.equal(m.funds().available,m.cash);
});
test("short, simultaneous accounts, self-cross and insufficient margin",()=>{
  const m=create(),other=create();
  const pending=send(m,"sell",9854);
  assert.ok(send(m,"buy",9855).error);
  m.cancel(pending.ref);
  send(m,"sell",9845);
  assert.equal(m.positions[0].direction,"3");
  assert.equal(other.orders.length,0);
  assert.equal(send(m,"buy",9860).action,"buy_close");
  assert.equal(m.cash,999985);
  m.cash=10;
  assert.ok(send(m,"buy",9851).error);
});

test("individual tick sizes, reserves, execution and close on mixed products",()=>{
  const m=create();
  m.add("i2705",{price:800,tick:.5,multiplier:100});
  m.add("ag2702P9000",{price:50,tick:.5,multiplier:15});
  const order=(symbol,price,side="buy")=>m.order({symbol,side,price,lots:1,mode:"auto",replace_ref:null});
  assert.ok(order("i2705",799.75).error);
  const a=order("i2705",799.5), b=order("ag2702P9000",49.5);
  assert.equal(m.funds().frozen_margin,(799.5*100+49.5*15)*.15);
  m.cancel(a.ref);
  m.cancel(b.ref);
  assert.equal(m.funds().frozen_margin,0);
  order("i2705",800.5);
  order("ag2702P9000",50.5);
  assert.equal(m.funds().profit,-57.5);
  order("i2705",800,"sell");
  order("ag2702P9000",50,"sell");
  assert.equal(m.cash,1000000-57.5);
  assert.equal(m.positions.length,0);
});
test("decimal tick grids stay aligned and positive",()=>{
  const m=create();
  m.add("demo",{price:.1,tick:.1,multiplier:10});
  for(let i=0;i<200;i++){
    m.quote("demo",i<100?1:-1);
    const b=m.books.demo;
    assert.ok([...b.bid,...b.ask].every(([price])=>price>0&&Number.isInteger(price*10)));
  }
});
