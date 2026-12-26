// Run with NODE_PATH pointing to an installed Playwright package; uses isolated fixture data/storage.
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),path=require('node:path');
let chromium;try{({chromium}=require('playwright'))}catch{}
test('single-product configuration, independent charts, restore, spread and multi-product K lines',{skip:!chromium&&'Install Playwright or set NODE_PATH to run browser coverage'},async()=>{
  const browser=await chromium.launch({headless:true,executablePath:process.env.SR_CHROMIUM});
  try{
    const context=await browser.newContext({viewport:{width:1280,height:900}}),tab=await context.newPage(),errors=[];
    tab.on('pageerror',error=>(errors.push(error.message),console.error('Browser:',error.message)));
    let price=5800,timePremium=100,mergeHistory=false,historyAvailable=true,datedRequests=0;
    const reminderRules=new Map();
    const contracts=['SHFE.au2612','SHFE.au2702'].flatMap(symbol=>[
      {symbol,kind:'future'},...['C','P'].flatMap(option_type=>[5000,6000,7000].map(strike=>({symbol:symbol+option_type+strike,kind:'option',option_type,strike,underlying:symbol})))
    ]);
    await context.route('https://structure-reminder.test/**',async route=>{
      const url=new URL(route.request().url());
      if(url.pathname.startsWith('/api/')){
        let data={ok:true};
        if(url.pathname==='/api/status')data={ready:true};
        if(url.pathname==='/api/product-names')data={SHFE:{au:'黄金',ag:'白银'}};
        if(url.pathname==='/api/reminders'){
          const method=route.request().method(),rule=route.request().postDataJSON();
          if(method==='POST')reminderRules.set(rule.id,rule);
          if(method==='DELETE')reminderRules.delete(rule.id);
          data={rules:[...reminderRules.values()],events:[]};
        }
        if(url.pathname==='/api/main-contracts')data={ok:true,contracts:[{symbol:'SHFE.au2612',code:'au',exchange:'SHFE',name:'黄金'},{symbol:'SHFE.ag2612',code:'ag',exchange:'SHFE',name:'白银'}]};
        if(url.pathname==='/api/contract-specs')data={ok:true,specs:{}};
        if(url.pathname==='/api/contracts')data={ok:true,contracts,requested_symbol:contracts.some(c=>c.symbol===url.searchParams.get('q'))?url.searchParams.get('q'):null};
        if(url.pathname==='/api/option-quotes')data={ok:true,quotes:Object.fromEntries(contracts.map(c=>[c.symbol,{volume:c.symbol==='SHFE.au2612P6000'?9000:c.symbol==='SHFE.au2702'?8000:100,datetime:'2026-11-27 09:00:00'}]))};
        if(url.pathname==='/api/bars'){
          assert(!url.searchParams.get('symbol').startsWith('@'),'calculated identifiers must not reach the market API');
          const dated=url.searchParams.has('from');
          if(dated){
            datedRequests++;
            if(!historyAvailable)return route.fulfill({status:404,json:{ok:false,error:'历史数据已清理'}});
          }
          const period=Number(url.searchParams.get('period'))||1;
          const now=dated&&url.searchParams.get('to')==='2026-11-11'?Date.parse('2026-11-11T10:00:00+08:00')/1000:Math.floor(Date.now()/1000/period)*period;
          const symbol=url.searchParams.get('symbol'),option=contracts.find(c=>c.symbol===symbol&&c.kind==='option');
          const future=symbol.includes('2702')?6000:price;
          const base=option?timePremium+Math.max(0,option.option_type==='C'?future-option.strike:option.strike-future):future;
          const count=mergeHistory?240:50;
          data={ok:true,bars:Array.from({length:count},(_,i)=>({
            ts:now-(count-1-i)*period-(mergeHistory&&i<200?3*86400:0),
            open:base+i-49,high:base+i-(mergeHistory?47:48),low:base+i-50,close:base+i-(mergeHistory?48:49),volume:10
          })),quote:{last_price:base,price_tick:1,datetime:new Date().toISOString()}};
        }
        return route.fulfill({json:data});
      }
      const name=url.pathname==='/'?'index.html':path.basename(url.pathname);
      try{return route.fulfill({body:await fs.readFile(path.join(__dirname,name)),contentType:name.endsWith('.js')?'application/javascript':name.endsWith('.css')?'text/css':'text/html'})}
      catch{return route.fulfill({status:404,body:'Not found'})}
    });
    await tab.goto('https://structure-reminder.test/');
    await tab.locator('#newpage').click();
    await tab.getByRole('button',{name:'黄金',exact:false}).click();
    const inspector=tab.locator('.sr-inspector');
    await inspector.waitFor({state:'visible'});
    assert.equal(await tab.locator('#menu').evaluate(e=>e.open),false);
    assert.equal(await inspector.locator('.sr-series-modes button.active').textContent(),'K线');
    await inspector.getByRole('button',{name:'虚值',exact:true}).click();
    assert.equal(await inspector.getByRole('button',{name:'批量选择',exact:true}).count(),0);
    await inspector.locator('.sr-row select').first().selectOption('4');
    await inspector.getByRole('button',{name:'配置',exact:true}).click();
    const dialog=tab.locator('#menu');
    await tab.waitForFunction(()=>document.querySelector('[aria-label="第1腿期权"]')?.options[1]?.value==='SHFE.au2612P6000');
    await dialog.getByLabel('第1腿搜索',{exact:true}).fill('p6000');
    assert.equal(await dialog.getByLabel('第1腿期权',{exact:true}).locator('option').count(),2);
    await dialog.getByLabel('第1腿期权',{exact:true}).selectOption('SHFE.au2612P6000');
    assert.equal(await dialog.getByRole('button',{name:'确定并上图'}).isEnabled(),true);
    await dialog.getByLabel('包含实值（不扣除内在价值，显示期权价格之和）').check();
    await dialog.getByRole('button',{name:'确定并上图'}).click();
    await tab.waitForFunction(()=>panels[0].bars.at(-1)?.close===300);
    assert.equal(await tab.evaluate(()=>DerivedSeries.parse(panels[0].symbol).ignoreIntrinsic),true);
    await tab.reload();
    await tab.waitForFunction(()=>panels[0].bars.at(-1)?.close===300);
    await tab.locator('#control-panel').click();
    await inspector.getByRole('button',{name:'配置',exact:true}).click();
    assert.equal(await dialog.getByLabel('包含实值（不扣除内在价值，显示期权价格之和）').isChecked(),true);
    await dialog.getByLabel('包含实值（不扣除内在价值，显示期权价格之和）').uncheck();
    await dialog.getByLabel('第2腿期权',{exact:true}).selectOption('SHFE.au2612C6000');
    await dialog.getByRole('button',{name:'预览计算',exact:true}).click();
    await dialog.getByRole('status').filter({hasText:'当前值 200'}).waitFor();
    await dialog.getByRole('button',{name:'确定并上图'}).click();
    await tab.waitForFunction(()=>panels[0].bars.length===50);
    assert.equal(await tab.evaluate(()=>panels[0].bars.at(-1).close),200);
    await inspector.locator('.sr-map button').nth(1).click();
    await inspector.getByRole('button',{name:'配置',exact:true}).click();
    await dialog.getByLabel('第1腿期权',{exact:true}).selectOption('SHFE.au2612P5000');
    await dialog.getByLabel('第2腿期权',{exact:true}).selectOption('SHFE.au2612P7000');
    await dialog.getByRole('button',{name:'确定并上图'}).click();
    await tab.waitForFunction(()=>panels[1].bars.length===50);
    assert.equal(await tab.evaluate(()=>panels[1].bars.at(-1).close),200);
    assert.equal(await tab.evaluate(()=>panels[2].symbol),'');
    price=5700;timePremium=150;
    await tab.waitForFunction(()=>panels[0].quote?.last_price===300&&panels[1].quote?.last_price===300);
    await tab.reload();
    await tab.waitForFunction(()=>panels[0].bars.length&&panels[1].bars.length);
    assert.equal(await tab.evaluate(()=>page.mode),'otm');
    assert.equal(await tab.evaluate(()=>panels[0].bars.at(-1).close),300);
    assert.equal(await tab.evaluate(()=>panels[1].bars.at(-1).close),300);
    await tab.locator('#control-panel').click();
    await inspector.getByRole('button',{name:'价差',exact:true}).click();
    await inspector.getByRole('button',{name:'配置',exact:true}).click();
    await tab.waitForFunction(()=>document.querySelector('[aria-label="第1腿期货"]')?.options[1]?.value==='SHFE.au2702');
    await dialog.getByLabel('第1腿搜索',{exact:true}).fill('au2612');
    assert.equal(await dialog.getByLabel('第1腿期货',{exact:true}).locator('option').count(),2);
    await dialog.getByLabel('第1腿期货',{exact:true}).selectOption('SHFE.au2612');
    await dialog.getByLabel('第2腿期货',{exact:true}).selectOption('SHFE.au2702');
    await dialog.getByRole('button',{name:'确定并上图'}).click();
    await tab.waitForFunction(()=>panels[0].bars.at(-1)?.close===-300);
    await tab.screenshot({path:'/tmp/structure-reminder-spread.png'});
    await inspector.getByRole('button',{name:'虚值',exact:true}).click();
    await tab.waitForFunction(()=>panels[1].bars.at(-1)?.close===300);
    await tab.screenshot({path:'/tmp/structure-reminder-otm.png'});
    await inspector.getByRole('button',{name:'配置',exact:true}).click();
    await dialog.getByLabel('第1腿期权',{exact:true}).waitFor();
    assert.equal(await dialog.getByLabel('第1腿期权',{exact:true}).inputValue(),'SHFE.au2612P6000');
    await tab.screenshot({path:'/tmp/structure-reminder-config.png'});
    await dialog.getByRole('button',{name:'取消',exact:true}).click();
    assert.equal(await tab.evaluate(()=>page.name),'虚值au');
    const beforeMix=await tab.evaluate(()=>panels.map(p=>p.symbol));
    await inspector.getByRole('button',{name:'Mix',exact:true}).click();
    assert.deepEqual(await tab.evaluate(()=>panels.map(p=>p.symbol)),beforeMix);
    assert.equal(await tab.evaluate(()=>page.name),'mixau');
    await inspector.locator('.sr-map button').nth(2).click({modifiers:['Control']});
    assert.deepEqual(await tab.evaluate(()=>[...selectedSlots].sort()),[0,2]);
    await inspector.getByLabel('所选图周期').selectOption('300');
    assert.deepEqual(await tab.evaluate(()=>panels.map(periodOf)),['300','60','300','60']);
    await inspector.locator('.sr-chart-modes').getByRole('button',{name:'价差',exact:true}).click();
    assert.deepEqual(await tab.evaluate(()=>panels.map(chartMode)),['spread','otm','spread','otm']);
    assert.equal(await tab.evaluate(()=>panels[1].symbol),beforeMix[1]);
    await inspector.getByRole('button',{name:'配置所选 2 图',exact:true}).click();
    await dialog.getByLabel('第1腿期货',{exact:true}).selectOption('SHFE.au2612');
    await dialog.getByLabel('第2腿期货',{exact:true}).selectOption('SHFE.au2702');
    await dialog.getByRole('button',{name:'确定并上图'}).click();
    await tab.waitForFunction(()=>panels[0].bars.at(-1)?.close===-300&&panels[2].bars.at(-1)?.close===-300);
    await inspector.locator('.sr-map button').nth(2).click();
    await inspector.locator('.sr-chart-modes').getByRole('button',{name:'K线',exact:true}).click();
    assert.equal(await tab.evaluate(()=>panels[2].symbol),'SHFE.au2612');
    assert.equal(await tab.evaluate(()=>chartMode(panels[0])),'spread');
    const mixedSymbols=await tab.evaluate(()=>panels.map(p=>p.symbol));
    await inspector.getByRole('button',{name:'单独选择合约',exact:true}).click();
    await dialog.getByRole('button',{name:'将 SHFE.au2612 放入所选附图',exact:true}).click();
    assert.deepEqual(await tab.evaluate(()=>panels.map(p=>p.symbol)),mixedSymbols);
    await tab.reload();
    await tab.waitForFunction(()=>panels[0].bars.length&&panels[1].bars.length&&panels[2].bars.length);
    assert.deepEqual(await tab.evaluate(()=>panels.map(chartMode)),['spread','otm','kline','otm']);
    await tab.locator('#control-panel').click();
    await tab.screenshot({path:'/tmp/structure-reminder-mix-all.png'});
    await inspector.locator('.sr-chart-modes').getByRole('button',{name:'虚值',exact:true}).click();
    assert.equal(await tab.evaluate(()=>panels[0].symbol),beforeMix[0]);
    await tab.screenshot({path:'/tmp/structure-reminder-mix.png'});
    await inspector.locator('.sr-series-modes').getByRole('button',{name:'K线',exact:true}).click();
    assert.equal(await tab.evaluate(()=>panels[0].symbol),'SHFE.au2612');
    assert.equal(await inspector.getByRole('button',{name:'批量选择',exact:true}).count(),1);
    await tab.locator('#newpage').click();
    await tab.getByRole('button',{name:'黄金',exact:false}).click({modifiers:['Meta']});
    await tab.getByRole('button',{name:'白银',exact:false}).click({modifiers:['Meta']});
    tab.once('dialog',dialog=>dialog.accept('双品种'));
    await tab.getByRole('button',{name:'显示所选',exact:true}).click();
    assert.equal(await tab.evaluate(()=>page.multiProduct),true);
    assert.equal(await tab.evaluate(()=>page.mode),'kline');
    assert.equal(await inspector.getByRole('button',{name:'虚值',exact:true}).isDisabled(),true);
    mergeHistory=true;
    await tab.evaluate(()=>Promise.all(panels.filter(chart=>chart.symbol).map(refresh)));
    await inspector.locator('.sr-map button').first().click();
    await inspector.locator('.sr-map button').nth(1).click({modifiers:['Meta']});
    await inspector.getByRole('button',{name:'Merge',exact:true}).click();
    assert.equal(await dialog.evaluate(e=>e.open),false);
    assert.equal(await inspector.locator('.sr-map').count(),1);
    await inspector.getByRole('button',{name:'合并 2 图',exact:true}).click();
    await tab.waitForFunction(()=>panels[1].mergeFrame?.last===239.5);
    assert.equal(await tab.evaluate(()=>panels[0].el.hidden),true);
    const recent=await tab.evaluate(()=>panels[1].mergeFrame);
    assert.equal(recent.left,78);
    assert(recent.start>recent.first);
    assert(recent.width/(recent.end-recent.start)>=6);
    await inspector.getByRole('button',{name:'显示全部',exact:true}).click();
    await tab.waitForFunction(()=>panels[1].mergeFrame.start===-.5);
    await tab.locator('#control-panel').click();
    const details=tab.locator('.merge-layer-values');
    assert.equal(await details.count(),2);
    const canvas=tab.locator('.merge-chart canvas');
    const box=await canvas.boundingBox();
    await tab.evaluate(()=>{
      const chart=panels[1],ctx=chart.ctx,fillText=ctx.fillText;
      chart.axisText=[];
      ctx.fillText=function(text,x,y,maxWidth){
        if(x<chart.mergeFrame.left)chart.axisText.push({text,x,color:this.fillStyle});
        return fillText.call(this,text,x,y,maxWidth);
      };
    });
    await tab.mouse.move(box.x+box.width/2,box.y+box.height/2);
    await tab.waitForFunction(()=>[...document.querySelectorAll('.merge-layer-values')].some(row=>row.textContent.includes('无行情')));
    const earlier=await details.allTextContents();
    assert(earlier.some(text=>text.includes('收 ')));
    assert(earlier.every(text=>!text.includes(':')));
    assert.match(await tab.locator('.merge-chart .sr-merge-heading').textContent(),/^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}$/);
    await tab.evaluate(()=>{panels[1].axisText.length=0});
    await tab.mouse.move(box.x+box.width-10,box.y+box.height/2);
    await tab.waitForFunction(()=>[...document.querySelectorAll('.merge-layer-values')].every(row=>row.textContent.includes('量 10')));
    const tags=await tab.evaluate(()=>panels[1].axisText.filter(entry=>entry.color==='#ffffff'));
    assert.equal(new Set(tags.map(tag=>tag.x)).size,2);
    for(const row of await details.allTextContents())assert(tags.some(tag=>row.includes('收 '+tag.text)));
    await tab.keyboard.press('Control+Slash');
    await tab.waitForFunction(()=>panels[1].mergeFrame.end-panels[1].mergeFrame.start===192);
    const horizontal=await tab.evaluate(()=>panels[1].mergeViewport);
    await tab.keyboard.press('Control+Shift+Period');
    await tab.waitForFunction(()=>panels[1].mergeY?.scale===1.25);
    assert.deepEqual(await tab.evaluate(()=>panels[1].mergeViewport),horizontal);
    await tab.mouse.move(box.x+30,box.y+box.height/2);
    await tab.mouse.wheel(0,-100);
    await tab.waitForFunction(()=>panels[1].mergeY?.scale<1.25);
    await tab.mouse.dblclick(box.x+30,box.y+box.height/2);
    await tab.waitForFunction(()=>panels[1].mergeY===null);
    await tab.locator('#control-panel').click();
    await inspector.getByRole('button',{name:'移除图层',exact:true}).click();
    await tab.waitForFunction(()=>!document.querySelector('.merge-chart'));
    await tab.evaluate(()=>{
      model.pageGroups=[{id:'metals',name:'金属组',color:'#32699a',collapsed:true}];
      model.pages=Array.from({length:36},(_,index)=>({
        ...newConfig('测试页 '+String(index).padStart(2,'0')),
        manualName:true,groupId:index>=32?'metals':undefined
      }));
      switchPage(model.pages[0]);
    });
    const search=tab.getByRole('button',{name:'搜索页面',exact:true});
    assert.equal(await tab.getByLabel('全局字号').count(),0);
    await tab.setViewportSize({width:560,height:800});
    const searchBox=await search.boundingBox();
    const panelBox=await tab.locator('#control-panel').boundingBox();
    assert.equal(searchBox.y,panelBox.y);
    assert.equal(searchBox.height,panelBox.height);
    await search.click();
    const query=dialog.getByRole('searchbox');
    const collapsed=dialog.locator('details');
    assert.equal(await collapsed.evaluate(node=>node.open),false);
    await collapsed.locator('summary').click();
    assert.deepEqual((await dialog.locator('.page-search-list button').allTextContents()).slice(-4),[
      '测试页 32','测试页 33','测试页 34','测试页 35'
    ]);
    await query.fill('测试页 35');
    await query.press('Enter');
    await tab.waitForFunction(()=>page.name==='测试页 35'&&document.querySelector('#tabs').scrollLeft>0);
    const locate=tab.locator('#tabs .page-tab.selected');
    await tab.waitForFunction(()=>{
      const nav=document.querySelector('#tabs'),node=nav.querySelector('.page-tab.selected');
      const target=node.getBoundingClientRect(),strip=nav.getBoundingClientRect();
      return target.left>=strip.left-1&&target.right<=strip.right+1;
    },null,{timeout:3000});
    assert.equal(await locate.getAttribute('draggable'),'true');
    const group=tab.getByRole('button',{name:'金属组',exact:true});
    assert.equal(await group.getAttribute('aria-expanded'),'true');
    const dragFrom=await tab.locator('#tabs .page-tab').filter({hasText:'测试页 34'}).boundingBox();
    const dragTo=await locate.boundingBox();
    const strip=await tab.locator('#tabs').boundingBox();
    await tab.mouse.move(Math.max(strip.x+8,dragFrom.x+dragFrom.width/2),dragFrom.y+10);
    await tab.mouse.down();
    await tab.mouse.move(dragTo.x+dragTo.width*.65,dragTo.y+10,{steps:12});
    await tab.mouse.move(dragTo.x+dragTo.width*.7,dragTo.y+10);
    const ghost=tab.locator('.page-drag-ghost');
    assert.equal(await ghost.textContent(),'测试页 34');
    const preview=await ghost.boundingBox();
    assert(Math.abs(preview.x-(dragTo.x+dragTo.width*.7+10))<3);
    await tab.mouse.up();
    assert.equal(await ghost.count(),0);
    await tab.waitForFunction(()=>model.pages.at(-2).name==='测试页 35',null,{timeout:3000});
    await group.click();
    assert.equal(await group.getAttribute('aria-expanded'),'false');
    await tab.reload();
    assert.equal(await group.getAttribute('aria-expanded'),'false');
    assert.equal(await tab.evaluate(()=>page.name),'测试页 35');
    await search.click();
    await dialog.getByRole('searchbox').fill('金属组');
    const fromRow=await dialog.getByRole('button',{name:'测试页 35',exact:true}).boundingBox();
    const toRow=await dialog.getByRole('button',{name:'测试页 33',exact:true}).boundingBox();
    await tab.mouse.move(fromRow.x+20,fromRow.y+fromRow.height/2);
    await tab.mouse.down();
    await tab.mouse.move(toRow.x+20,toRow.y+4,{steps:12});
    await tab.mouse.move(toRow.x+21,toRow.y+4);
    await tab.waitForFunction(()=>document.querySelector('.page-search-list .page-drop-shift'));
    assert.equal(await dialog.locator('.page-drag-ghost').textContent(),'测试页 35');
    await tab.mouse.up();
    assert.equal(await ghost.count(),0);
    await tab.waitForFunction(()=>model.pages.at(-3).name==='测试页 35',null,{timeout:3000});
    assert.deepEqual(await dialog.locator('.page-search-item button').allTextContents(),[
      '测试页 32','测试页 35','测试页 33','测试页 34'
    ]);
    await tab.keyboard.press('Escape');
    await group.click({button:'right'});
    await dialog.getByRole('button',{name:'解散组',exact:true}).click();
    assert.equal(await tab.evaluate(()=>model.pages.length),36);
    assert.equal(await group.count(),0);
    await locate.locator('.page-tab-name').click({button:'right'});
    await dialog.getByRole('button',{name:'加入新组',exact:true}).click();
    await dialog.getByRole('textbox',{name:'组名',exact:true}).fill('临时组');
    await dialog.getByRole('button',{name:'保存',exact:true}).click();
    assert.equal(await tab.getByRole('button',{name:'临时组',exact:true}).count(),1);
    mergeHistory=false;
    const historyPage=await tab.evaluate(()=>{
      const historical=newConfig('历史页测试');
      historical.manualName=true;historical.groupId='historical-group';
      (model.pageGroups??=[]).push({id:historical.groupId,name:'历史组',color:'#32699a',collapsed:false});
      model.pages.push(historical);switchPage(historical);
      const dates={from:'2026-11-10',to:'2026-11-11'};
      assignSymbol(panels[0],'SHFE.au2612',dates);
      appendMergeLayers(panels[0],[{symbol:'SHFE.au2702',period:'60',days:3,dates}]);
      savePage();
      return {id:historical.id,dates};
    });
    await tab.waitForFunction(()=>{
      const chart=panels[0];
      return chart.seriesProgressNode?.label.textContent.includes('已存本地')&&
        [...(chart.mergeData?.values()||[])].some(entry=>entry.savedHistory);
    });
    const beforeRemoval=datedRequests;
    assert.equal(beforeRemoval,2);
    historyAvailable=false;
    await tab.reload();
    await tab.waitForFunction(()=>panels[0].bars.length===50&&panels[0].mergeData?.values().next().value?.savedHistory);
    assert.equal(datedRequests,beforeRemoval);
    assert.equal(await tab.evaluate(()=>panels[0].quote.datetime),'2026-11-11T02:00:00.000Z');
    reminderRules.set('history-rule',{id:'history-rule',page:historyPage.id,panel:0,symbol:'SHFE.au2612',mode:'near',pct:1,a:{ts:1,price:5800}});
    await tab.getByRole('button',{name:'删除 历史页测试',exact:true}).click();
    await tab.waitForFunction(()=>!model.pages.some(item=>item.name==='历史页测试'));
    assert.deepEqual(await tab.evaluate(async id=>{
      const db=await pageHistoryDb();
      return pageHistoryTransaction(db,'readonly',store=>store.getAllKeys(IDBKeyRange.bound([id],[id,[]])));
    },historyPage.id),[]);
    assert.equal(reminderRules.has('history-rule'),false);
    await tab.keyboard.press('Control+z');
    await tab.waitForFunction(()=>page?.name==='历史页测试'&&panels[0].bars.length===50&&panels[0].mergeData?.values().next().value?.savedHistory);
    assert.equal(await tab.locator('.page-group').filter({hasText:'历史组'}).getByRole('button',{name:'历史页测试',exact:true}).count(),1);
    assert.equal(reminderRules.has('history-rule'),true);
    assert.equal(datedRequests,beforeRemoval);
    await tab.keyboard.press('Control+Shift+z');
    await tab.waitForFunction(()=>!model.pages.some(item=>item.name==='历史页测试'));
    assert.equal(reminderRules.has('history-rule'),false);
    await tab.keyboard.press('Meta+z');
    await tab.waitForFunction(()=>page?.name==='历史页测试'&&panels[0].bars.length===50);
    assert.equal(datedRequests,beforeRemoval);
    contracts.push(
      {kind:'option',symbol:'SHFE.au2612P4500',option_type:'P',strike:4500,underlying:'SHFE.au2612'},
      {kind:'option',symbol:'SHFE.au2612C6500',option_type:'C',strike:6500,underlying:'SHFE.au2612'}
    );
    await tab.evaluate(()=>{
      const config=newConfig('笼子测试');config.mode='mix';config.layout='4';
      model.pages.push(config);switchPage(config);
      panels[0].config.mode='otm';
      assignSymbol(panels[0],DerivedSeries.encode('otm',['SHFE.au2612P5000','SHFE.au2612C6000'],true,true));
      assignSymbol(panels[1],'SHFE.au2702');savePage();
      configureDerived(panels[0],'single');
    });
    const cageGrid=dialog.locator('.sr-cage-options');
    await cageGrid.waitFor({state:'visible'});
    for(const width of [920,420]){
      await tab.setViewportSize({width,height:800});
      assert.equal(await cageGrid.evaluate(grid=>{
        const edge=grid.getBoundingClientRect().right;
        return [...grid.children].every(label=>{
          const [check,text]=label.children;
          const gap=text.getBoundingClientRect().left-check.getBoundingClientRect().right;
          return gap>=0&&gap<=8&&label.getBoundingClientRect().right<=edge+1;
        });
      }),true);
    }
    const expanded=dialog.getByRole('checkbox',{name:'2× · P4500 + C6500',exact:true});
    await expanded.check();
    await dialog.getByLabel('第2腿期权',{exact:true}).selectOption('SHFE.au2612C7000');
    const missing=dialog.getByRole('checkbox',{name:'2× · P4000 + C8000 · 未挂牌',exact:true});
    assert.equal(await missing.isDisabled(),true);
    await dialog.getByLabel('第2腿期权',{exact:true}).selectOption('SHFE.au2612C6000');
    assert.equal(await expanded.isChecked(),false);
    await dialog.getByRole('checkbox',{name:'1× · P5000 + C6000',exact:true}).check();
    await expanded.check();
    await dialog.getByRole('button',{name:'确定并上 2 图',exact:true}).click();
    assert.deepEqual(await tab.evaluate(()=>({
      visible:visiblePanels().length,
      base:DerivedSeries.parse(panels[0].symbol).legs,
      untouched:panels[1].symbol,
      added:DerivedSeries.parse(panels.at(-1).symbol)
    })),{
      visible:5,base:['SHFE.au2612P5000','SHFE.au2612C6000'],untouched:'SHFE.au2702',
      added:{mode:'otm',legs:['SHFE.au2612P4500','SHFE.au2612C6500'],
        options:[
          {symbol:'SHFE.au2612P4500',underlying:'SHFE.au2612',side:'P',strike:4500,product:'shfe.au'},
          {symbol:'SHFE.au2612C6500',underlying:'SHFE.au2612',side:'C',strike:6500,product:'shfe.au'}
        ],ignoreIntrinsic:true,overlay:true,sources:['SHFE.au2612P4500','SHFE.au2612C6500']}
    });
    await tab.reload();
    await tab.evaluate(()=>configureDerived(panels.at(-1),'single'));
    await tab.waitForFunction(()=>document.querySelector('[aria-label="第2腿期权"]')?.value==='SHFE.au2612C6000');
    assert.equal(await dialog.getByLabel('第1腿期权',{exact:true}).inputValue(),'SHFE.au2612P5000');
    assert.equal(await expanded.isChecked(),true);
    await dialog.getByRole('button',{name:'确定并上图',exact:true}).click();
    assert.equal(await tab.evaluate(()=>DerivedSeries.parse(panels.at(-1).symbol).legs[0]),'SHFE.au2612P4500');
    historyAvailable=true;
    await tab.evaluate(()=>{
      const today=new Date(Date.now()+28800000).toISOString().slice(0,10);
      const chart=panels[0];
      assignSymbol(chart,chart.symbol,{from:'2026-01-01',to:today});savePage();
    });
    await tab.waitForFunction(()=>panels[0].bars.length&&panels[0].seriesProgressNode.label.textContent.includes('已存本地'));
    const prior=await tab.evaluate(()=>panels[0].bars.at(-1).close);
    timePremium+=20;
    await tab.waitForFunction(value=>panels[0].bars.at(-1)?.close===value+40,prior,{timeout:6000});
    assert.deepEqual(errors,[]);
    console.log('Verified live recalculation, P+C/P+P, independent empty slots, reload, mode restoration, negative spread, multi-select, inline merge, session spacing, compact left axes, close price tags, linked vertical zoom, axis shortcuts and synchronized OHLCV.');
  }finally{await browser.close()}
});
