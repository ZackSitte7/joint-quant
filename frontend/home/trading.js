const terminal = $("trading"),
  practice = live ? broker : new PracticeMarket([]);
let pair = [],
  viewIndex = 0;
const money = (x) =>
  x==null||!Number.isFinite(x)?"—":x.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
const markup = new WeakMap();
function setHTML(el,html){
  if(markup.get(el)===html)return;
  el.innerHTML=html;
  markup.set(el,html);
}
function updateDepth(levels,rows){
  const body=levels.firstElementChild;
  const previous=markup.get(levels);
  if(!Array.isArray(previous)||previous.length!==rows.length){
    levels.innerHTML='<div class="ladderBody">'+rows.join("")+'</div>';
  }else{
    rows.forEach((row,i)=>{
      if(previous[i]!==row)body.children[i].outerHTML=row;
    });
  }
  markup.set(levels,rows);
}
const frozen = new Map(), referencePrices = new Map();
let following = true;
function selectBooks() {
  frozen.clear(); referencePrices.clear();
  let name=current.title;
  if(served){
    pair=current.books.map(shortCode);
    historyByBook.clear();
    watchBooks();
  }else{
  const [, code, month] = current.symbol.match(/^([a-z]+)(\d+)/i);
  const [, , base, gap] = products.find((x) => x[1] === code);
  const [tick, multiplier] = {
    ag: [1, 15],
    cu: [10, 5],
    au: [0.02, 1000],
    rb: [1, 10],
    m: [1, 10],
    SR: [1, 10],
    i: [0.5, 100],
    ru: [5, 10],
  }[code];
  const ym = month.padStart(4, "2");
  pair = [0, 1].map((i) => {
    const date = new Date(
      2000 + Number(ym.slice(0, 2)),
      Number(ym.slice(2)) - 1 + i,
      1,
    );
    const suffix =
      String(date.getFullYear()).slice(-2) +
      String(date.getMonth() + 1).padStart(2, "0");
    const symbol = code + (code === "SR" ? suffix.slice(1) : suffix);
    practice.add(symbol, { price: base + i * gap, tick, multiplier });
    return symbol;
  });
  if (!following) pair.forEach((s) => {if(practice.books[s]?.last)frozen.set(s, practice.books[s].last);});
  }
  $("books").innerHTML = pair
    .map(
      (
        s,
      ) => `<div class="book" data-symbol="${s}"><div class="bookTitle" title="右键调整列宽和行高"><b>${s}　${live?productTitle(current.books[pair.indexOf(s)]):name}</b><div class="legInfo"><span></span><strong></strong></div></div>
 <div class="depth"><div>记录</div><div>买挂</div><div>价格</div><div>卖挂</div><div>当前</div></div><div class="levels"></div></div>`,
    )
    .join("");
  renderPractice();
}
function renderPractice() {
  soundReports();
  const [left=152, right=0] = pair.map((s) => sizes(s).width);
  terminal.style.setProperty("--bookWidth", left + (right||152) + 17 + "px");
  const open = practice.orders.filter((o) => ["1","3","sent","a"].includes(o.status));
  for (const el of $("books").children) {
    const s = el.dataset.symbol,
      b = practice.books[s],
      levels = el.querySelector(".levels");
    const { width, height } = sizes(s),
      rowH = height * 0.24;
    el.style.width = width + "px";
    el.style.setProperty("--lineH", rowH + "px");
    const stale=live&&!isFresh(b);
    el.classList.toggle("stale",stale);
    el.querySelector(".bookTitle").title=(stale?"行情停更 · ":"报价 ")+(b?.stamp||"等待中")+" · 右键设置";
    const pnl=positionPnl(practice.positions,s,b);
    const info=el.querySelector(".legInfo");
    info.firstElementChild.textContent=pnl.summary;
    info.lastElementChild.className=pnl.tone;
    info.lastElementChild.textContent=pnl.text==="—"?"—":pnl.text+" 元";
    info.title="持仓浮盈亏（元） · "+(stale?"上次报价 · ":"")+"右键设置";
    if(!b?.tick||!(b.last||b.anchor)){
      setHTML(levels,'<div class="waiting">等待天勤盘口</div>');
      continue;
    }
    if(!following&&!frozen.has(s))frozen.set(s,b.last||b.anchor);
    const now = performance.now(),
      center = frozen.get(s) ?? (b.last||b.anchor);
    const view = historyByBook.get(s) ?? {
      last: b.last,
      center,
      trails: new Map(),
    };
    historyByBook.set(s, view);
    if (!following && !referencePrices.has(s)) referencePrices.set(s,b.last);
    if(!view.last&&b.last)view.last=b.last;
    if (view.last !== b.last && b.last && view.last) {
      view.trails.set(view.last, {
        at: now,
        dir: b.last > view.last ? "rise" : "fall",
      });
      view.last = b.last;
    }
    for (const [p, v] of view.trails)
      if (now - v.at >= 1100) view.trails.delete(p);
    const holding = practice.positions.find(
      (p) => p.symbol === s && p.position > 0,
    );
    const side = holding?.direction === "2" ? "多" : "空";
    const average = holding?.open_cost>0
      ? +(
          Math.round(
            holding.open_cost / (holding.position * b.multiplier * b.tick),
          ) * b.tick
        ).toFixed(8)
      : null;
    const half = Math.max(5, Math.floor((levels.clientHeight / rowH - 1) / 2));
    const bids = new Map(b.bid),
      asks = new Map(b.ask);
    const html = [];
    for (let i = half; i >= -half; i--) {
      const price = +(center + i * b.tick).toFixed(8);
      if(price<=0)continue;
      const disabled=live&&(stale||!accountReady||!quotesReady||!b.lower||price<b.lower||price>b.upper)?"disabled":"";
      const order = open.find((o) => o.symbol === s && o.price === price);
      const trail = price === b.last ? null : view.trails.get(price);
      const fx = trail
        ? 'class="trail ' +
          trail.dir +
          '" style="animation-delay:-' +
          Math.round(now - trail.at) +
          'ms"'
        : "";
      const basis = price === average;
      html.push(
        `<div class="level${referencePrices.get(s)===price?" reference":""}${basis ? " basis" : ""}${price !== b.last ? "" : " last"}" data-price="${price}">${order?.external?"<div>挂"+order.remaining+"</div>":order ? '<button class="working" data-ref="' + order.ref + '">' + (order.bucket ? "P" : "K") + order.remaining + "</button>" : basis ? `<div class="holding ${side==="多"?"long":"short"}" aria-label="${side}仓 ${holding.position} 手">${holding.position}<svg viewBox="0 0 10 14" aria-hidden="true"><path d="M5 13V2M1 6l4-4 4 4" fill="none" stroke="currentColor" stroke-width="1.7"/></svg></div>` : "<div></div>"}<button ${disabled} data-side="buy" class="${bids.has(price) ? "bid" : ""}" title="买入 ${price}">${bids.get(price) || ""}</button><b ${fx}>${price}</b><button ${disabled} data-side="sell" class="${asks.has(price) ? "ask" : ""}" title="卖出 ${price}">${asks.get(price) || ""}</button><em class="${b.tape?.[0]?.[2]||""}">${price !== b.tape?.[0]?.[0] ? "" : b.tape[0][1]}</em></div>`,
      );
    }
    updateDepth(levels,html);
    const shift = (view.center - center) / b.tick;
    if (shift && Math.abs(shift) < half && !reduce)
      levels.firstElementChild.animate(
        [
          { transform: "translateY(" + shift * rowH + "px)" },
          { transform: "none" },
        ],
        { duration: 185, easing: "cubic-bezier(.2,.7,.3,1)" },
      );
    view.center = center;
  }
  const f = practice.funds();
  if(live){
    const stale=pair.filter(s=>!isFresh(broker.books[s]));
    $("linkState").textContent=(accountReady?"SimNow 已连接":"SimNow 未连接")+
      (!quotesReady?" · 天勤未就绪":stale.length?" · "+stale.join("、")+" 无新报价":" · 天勤行情");
  }
  syncSummary(f);
  setHTML($("cash"),
    (live?'<div class="sim">SimNow<br>'+(accountReady?(fundsPending?"资金同步中":"模拟账户"):"未连接")+'</div>':'<div class="sim">本地模拟<br>练习账户</div>') +
    [
      ["账户权益", f.balance],
      ["可用资金", f.available],
      ["占用保证金", f.margin],
      ["冻结保证金", f.frozen_margin],
      ["浮动盈亏", f.profit],
    ]
      .map(([label, v]) => "<div>" + label + "<b>" + money(v) + "</b></div>")
      .join(""));
  const pos = practice.positions.map((p) => [
    p.symbol,
    p.direction === "2" ? "多" : "空",
    p.position + " 手",
    "均价 " +
      money(p.open_cost / p.position / practice.books[p.symbol]?.multiplier),
    "冻结 " + p.frozen,
  ]);
  const orders = open.map((r) => [
    r.symbol,
    r.side === "buy" ? "买" : "卖",
    r.bucket ? "平" : "开",
    r.price,
    r.remaining + " 手",
    r.external?"其他会话":'<button data-ref="' + r.ref + '">撤单</button>',
  ]);
  const trades = practice.trades
    .slice(-50)
    .reverse()
    .map(([s, , side, bucket, price, lots, time]) => [
      s,
      side === "0" ? "买" : "卖",
      bucket === "0" ? "开" : "平",
      price,
      lots + " 手",
      time,
    ]);
  const records=live?orderHistory.slice().reverse().map(r=>[r[0],(r[5]==="0"?"买":"卖")+(r[6]==="0"?"开":"平"),r[7],r[9]+"/"+r[8],({"0":"全成","1":"部成","2":"部成结束","3":"挂单","4":"未成结束","5":"已撤","a":"已收到"})[r[4]]||"待确认"]):[];
  const lists = [pos, orders, trades, records];
  setHTML(
    $("views"),
    (live?["持仓","挂单","成交","委托"]:["持仓", "当前委托", "成交"])
      .map(
        (label, i) =>
          '<button data-view="' +
          i +
          '" class="' +
          (i === viewIndex ? "on" : "") +
          '">' +
          label +
          " " +
          [pos.length, orders.length, practice.trades.length,records.length][i] +
          "</button>",
      )
      .join(""),
  );
  setHTML(
    $("ledger"),
    lists[viewIndex]
      .map(
        (row) =>
          "<div>" +
          row.map((x) => "<span>" + x + "</span>").join("") +
          "</div>",
      )
      .join("") || ["暂无持仓", "暂无挂单", "暂无成交","暂无委托"][viewIndex],
  );
}
function practiceClick(e) {
  const btn = e.target.closest("button");
  if (!btn || btn.disabled || !prepared || terminal.style.pointerEvents !== "auto") return;
  const d = btn.dataset;
  if (e.type === "contextmenu") {
    if (!d.side) return;
    e.preventDefault();
  }
  if (d.side) {
    if(current?.managed)return report("自动管理中，请先停止策略再手动下单");
    if(live&&e.type==="contextmenu"&&e.button!==2)return;
    const symbol = btn.closest(".book").dataset.symbol,
      side = d.side,
      price = +btn.parentElement.dataset.price,
      lots = e.type === "contextmenu" ? 2 : 1;
    const old = practice.orders.find(
      (o) => o.symbol === symbol && o.side === side && ["1","3"].includes(o.status) && !o.external,
    );
    const r = practice.order({
      symbol,
      side,
      price,
      lots,
      mode: $("auto").value,
      replace_ref: old?.ref ?? null,
      click_id: crypto.randomUUID(),
    });
    if(live)return;
    $("report").textContent =
      r.error ||
      symbol +
        " · " +
        (side === "buy" ? "买" : "卖") +
        (r.bucket ? "平" : "开") +
        " " +
        lots +
        " 手 · " +
        (r.status === "0" ? "成交" : "挂单") +
        " " +
        (practice.events.at(-1)?.fill_price ?? price);
    viewIndex = r.status === "3" ? 1 : 0;
  } else if (d.ref) {
    if(live)return broker.cancel(d.ref);
    $("report").textContent = practice.cancel(d.ref).error || d.ref + " 已撤单";
  } else if (d.view !== undefined) viewIndex = +d.view;
  renderPractice();
}
terminal.addEventListener("click", practiceClick);
terminal.addEventListener("contextmenu", practiceClick);
$("silence").onclick = () => $("sound").click();
$("sound").addEventListener("click", () => {
  $("silence").textContent = $("sound").title === "静音" ? "音效开" : "音效关";
});
function setFollow(enabled) {
  following = enabled;
  followTimers.forEach((timer) => clearTimeout(timer));
  followTimers.clear();
  for (const symbol of pair) {
    const last = practice.books[symbol]?.last;
    if(!last)continue;
    frozen.set(symbol, enabled ? last : (frozen.get(symbol) ?? last));
  }
  if (enabled) frozen.clear();
  referencePrices.clear();
  $("center").classList.toggle("on", enabled);
  $("center").setAttribute("aria-pressed", String(enabled));
  $("report").textContent = enabled
    ? "两列已跟随最新价"
    : "已固定价格梯 · 行情继续更新";
  renderPractice();
}
$("center").onclick = () => setFollow(!following);
setInterval(() => {
  if (served||!pair.length) return;
  const before = practice.trades.length;
  practice.tick();
  if (before !== practice.trades.length)
    $("report").textContent = practice.trades.at(-1)[0] + " · 模拟挂单成交";
  if (prepared) renderPractice();
  else syncSummary(practice.funds());
}, 500);
window.addEventListener("resize", () => {
  if (prepared) renderPractice();
  else syncSummary(practice.funds());
});

function syncSummary(f) {
  document.querySelector(".funds h1").firstChild.nodeValue =
    money(f.balance) + " ";
  $("dayProfit").textContent = money(live?f.profit:f.balance - 1000000);
  const summary = document.querySelectorAll(".stats b");
  summary[0].textContent = money(f.available);
  summary[1].textContent = money(f.margin);
  summary[2].textContent =
    f.balance==null?"—":(f.balance ? (100 * f.margin) / f.balance : 0).toFixed(2) + "%";
}
$("books").addEventListener("pointerover", (e) => {
  const book = e.target.closest(".book");
  if (!book || book.contains(e.relatedTarget)) return;
  terminal.focus({ preventScroll: true });
});
terminal.tabIndex = -1;
const followTimers = new Map();
$("books").addEventListener(
  "wheel",
  (e) => {
    if (
      e.ctrlKey ||
      e.metaKey ||
      e.shiftKey ||
      !e.deltaY ||
      Math.abs(e.deltaX) > Math.abs(e.deltaY)
    )
      return;
    const el = e.target.closest(".book");
    if (!el) return;
    e.preventDefault();
    e.stopPropagation();
    const s = el.dataset.symbol,
      b = practice.books[s];
    if(!b?.tick)return;
    const anchor = frozen.get(s) ?? (b.last||b.anchor);
    const next = anchor - Math.sign(e.deltaY) * 3 * b.tick;
    frozen.set(s, +Math.max(b.lower, Math.min(b.upper, next)).toFixed(8));
    clearTimeout(followTimers.get(s));
    if (following)
      followTimers.set(
        s,
        setTimeout(() => {
          frozen.delete(s);
          followTimers.delete(s);
          if (prepared) renderPractice();
        }, 3000),
      );
    renderPractice();
  },
  { passive: false },
);
window.addEventListener("keydown", (e) => {
  if ($("instrumentDialog").open||e.target.closest?.("select,input,textarea")||!prepared || terminal.style.pointerEvents !== "auto" || e.repeat) return;
  if (e.key === "Escape" && !settings.hidden) {
    settings.hidden = true;
    return;
  }
  if (e.key === "Escape") {
    frozen.clear(); referencePrices.clear();
    if (!following) pair.forEach((s) => {if(practice.books[s]?.last)frozen.set(s, practice.books[s].last);});
    renderPractice();
  }
  if (e.code !== "Space") return;
  const symbol = document.querySelector(".book:hover")?.dataset.symbol;
  if (!symbol) return;
  e.preventDefault();
  const rows = practice.orders.filter(
    (o) => !o.external && ["1","3"].includes(o.status) && o.symbol === symbol,
  );
  rows.forEach((o) => practice.cancel(o.ref));
  if(live)return;
  $("report").textContent = symbol + " · 已撤 " + rows.length + " 笔模拟挂单";
  renderPractice();
});

const historyByBook = new Map(),
  dimensions = new Map();
let defaults = { width: 152, height: 80 },
  editing,
  lastEvent = 0;
try{
  const saved=JSON.parse(localStorage.getItem("quant.baseline.size"));
  if(saved?.width>=144&&saved.width<=210&&saved.height>=60&&saved.height<=150)defaults=saved;
}catch{}
function sizes(s) {
  if (!dimensions.has(s)) dimensions.set(s, { ...defaults });
  return dimensions.get(s);
}
const reports = Object.fromEntries(
  Object.entries({
    working: "cashreg",
    filled: "chimes",
    canceled: "Cancellation",
  }).map(([kind, file]) => [
    kind,
    new Audio((location.protocol === "file:" ? "../web/sounds/" : "/web/sounds/") + file + ".wav"),
  ]),
);
function soundReports() {
  const recent = practice.events.filter((e) => e.id > lastEvent);
  if (!recent.length) return;
  lastEvent = recent.at(-1).id;
  const event = recent.filter((e) => !e.silent && (!live||orderIds.has(e.click_id))).at(-1);
  const audio = reports[event?.kind];
  if (!audio || muted) return;
  // Match the loudest 50 ms of each report to the button click.
  const level={working:.2224,filled:.2835,canceled:.2675}
  audio.volume = .225 * .0676 / level[event.kind];
  audio.playbackRate=1.05;
  audio.currentTime = 0;
  audio.play().catch(() => {});
}
$("sound").addEventListener("click", () => {
  if (muted) Object.values(reports).forEach((a) => a.pause());
});
const settings = document.createElement("div");
settings.id = "ladderSettings";
settings.hidden = true;
settings.innerHTML =
  '<b></b><div><button data-w="-4">−</button><label></label><button data-w="4">+</button></div><div><button data-h="-5">−</button><label></label><button data-h="5">+</button></div><div><button data-all>应用两列</button><button data-default>设为默认</button></div>';
document.body.append(settings);
function refreshSettings() {
  const config = sizes(editing);
  settings.querySelector("b").textContent = editing + " · 盘口设置";
  settings.querySelectorAll("label")[0].textContent = "列宽 " + config.width;
  settings.querySelectorAll("label")[1].textContent =
    "行高 " + config.height + "%";
}
$("books").addEventListener("contextmenu", (e) => {
  const title = e.target.closest(".bookTitle");
  if (!title) return;
  e.preventDefault();
  editing = title.closest(".book").dataset.symbol;
  settings.hidden = false;
  refreshSettings();
  settings.style.left =
    Math.min(innerWidth - settings.offsetWidth - 6, e.clientX) + "px";
  settings.style.top =
    Math.min(innerHeight - settings.offsetHeight - 6, e.clientY) + "px";
});
settings.onclick = (e) => {
  const btn = e.target.closest("button");
  if (!btn) return;
  const d = btn.dataset,
    config = sizes(editing);
  if (d.w)
    config.width = Math.min(210, Math.max(144, config.width + Number(d.w)));
  if (d.h)
    config.height = Math.min(150, Math.max(60, config.height + Number(d.h)));
  if ("all" in d) pair.forEach((s) => dimensions.set(s, { ...config }));
  if ("default" in d){defaults={...config};localStorage.setItem("quant.baseline.size",JSON.stringify(defaults));}
  refreshSettings();
  renderPractice();
  expandDesk(1, true);
};
document.addEventListener(
  "pointerdown",
  (e) => {
    if (!settings.contains(e.target)) settings.hidden = true;
  },
  true,
);
window.addEventListener("message",e=>{if(e.source===desk.contentWindow && e.data==="desk-pointer")settings.hidden=true})
