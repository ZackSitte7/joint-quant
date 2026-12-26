const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(__dirname + '/workspace.js', 'utf8');
const chartX = source.slice(source.indexOf('function timeIndex('), source.indexOf('function linePixels('));
const draw = source.slice(source.indexOf('function drawUserLines('), source.indexOf('function pointAt('));
const run = vm.runInNewContext(chartX + draw + '\ndrawUserLines', {Number, Date, Math, String, periodOf:()=>60});
function drawMarker(price) {
  const texts = [], segments = [];
  const ctx = {save(){},restore(){},beginPath(){},moveTo(x,y){this.start=[x,y]},lineTo(x,y){segments.push([this.start,[x,y]])},stroke(){},setLineDash(){},fillText(t,x,y){texts.push([t,x,y])},measureText(t){return {width:t.length*6}}};
  const p = {config:{lines:[],trendMarkers:[{timestamp:150,price}]},dynamicList:[],tool:'none'};
  const g = {view:[{ts:100},{ts:200}],left:0,top:0,pw:200,ph:100,yy:price=>100-price};
  g.bars=g.view;
  run(p,ctx,g);
  return {texts, segments};
}
test('trend marker draws a price segment at the saved quote',()=>{
  const result=drawMarker(40);
  assert.ok(result.texts.some(([text])=>text==='价格 40'));
  assert.ok(result.segments.some(([[x1,y1],[x2,y2]])=>y1===60&&y2===60&&x2-x1===14));
});
test('older records without a saved price are not guessed',()=>{
  const result=drawMarker(null);
  assert.ok(result.texts.some(([text])=>text==='价格未记录'));
  assert.equal(result.segments.length,1);
});

test('active crosshair follows the pointer while linked charts use the candle center',()=>{
  const snippet=source.slice(source.indexOf('function crosshairX('),source.indexOf('function chartX('));
  const crosshair=vm.runInNewContext(snippet+'\ncrosshairX',{Math});
  assert.equal(crosshair(true,{x:73},50,200,0,20),73);
  assert.equal(crosshair(false,{x:73},50,200,0,20),60);
  assert.equal(crosshair(true,{x:300},50,200,0,20),250);
});

test('pointer coordinates stay aligned under page zoom',()=>{
  const snippet=source.slice(source.indexOf('function canvasPointer('),source.indexOf('function crosshairX('));
  const convert=vm.runInNewContext(snippet+'\ncanvasPointer');
  for(const scale of [0.75,1,1.25,1.3]){
    const canvas={clientWidth:800,clientHeight:400,getBoundingClientRect:()=>({left:30,top:50,width:800*scale,height:400*scale})};
    const point=convert(canvas,{clientX:30+250*scale,clientY:50+150*scale});
    assert.ok(Math.abs(point.x-250)<1e-9);
    assert.ok(Math.abs(point.y-150)<1e-9);
  }
});
