// Large Order 原型界面：品种树 + 提醒列表 + 订单流面板坞。
// 面板分配规则：
//  1. 每个合约最多一个面板；同一合约再报警只刷新、闪烁、计数 +1。
//  2. 一行最多 5 个面板；超过 5 个时分上下两行，各占一半高度，最多 10 个。
//  3. 没有空位时，新警报原地顶替“最久没报警、未固定”的预警面板，其次才顶替手动面板。
//  4. 全部固定时进入待看队列；有面板关闭后按顺序补位。
//  5. 关闭只能手动（× 或“全部关闭”）；自动收起默认关，可在参数里打开。
//     手动查看的面板（虚线框）不闪烁、不计时；该合约报警后转为预警面板。
(function () {
  const src = window.LiveSource || window.MockSource;
  const $ = (id) => document.getElementById(id);
  const dock = $('dock');
  const MIN_COL_W = 128, GAP = 10, LADDER_HALF = 22, MAX_HALF = 400;   // MAX_HALF：每边最多连续列这么多格，更远才压缩
  // 格子比例（同 CoinShot 订单流）：行高 / 字号 6 档，越小显示的价位越多。全局一档，面板可右键单独覆盖
  const ROW_SCALES = [{ h: 18, f: 9 }, { h: 15, f: 8.5 }, { h: 13, f: 8 }, { h: 11, f: 7.5 }, { h: 9, f: 7 }, { h: 7, f: 6 }];
  const FOLLOW_IDLE_MS = 3000;   // 手动滚动后停手多久恢复跟随
  const GHOST_MS = 900;          // 价格移动残影持续时间
  const EXTEND_ROWS = 20;        // 滚到边缘时每次多接的价位数
  const validCols = n => Number.isInteger(n) && n >= 1 && n <= Number(document.getElementById("colsSel").max);
  const ROW_CHOICES = [1, 2, 3, 4, 5, 6];
  let maxCols = 5;
  try { maxCols = validCols(+localStorage.getItem('largeOrderCols')) ? +localStorage.getItem('largeOrderCols') : 5; } catch (_) { /* 用默认 5 格 */ }
  let maxRows = 2;               // 1 = 永远不开第二排
  try { maxRows = ROW_CHOICES.includes(+localStorage.getItem('largeOrderRows')) ? +localStorage.getItem('largeOrderRows') : 2; } catch (_) { /* 用默认 2 行 */ }

  const ui = {
    params: {},
    lastId: 0,
    alerts: [],          // 新的在前
    unread: new Set(),
    panels: new Map(),   // symbol -> panel
    slots: [],           // 长度 = 列数 × 2；symbol | null
    cols: 0,
    queue: [],
    expanded: new Set(['bu']),
    filter: 'all',
    sound: true,
    mainAlerts: true,             // 主力合约的事件是否弹出提醒（全局）
    volRule: false,               // 开启后手数还要 ≥ 合约当日累计成交量 × VOL_RATIO 才弹出（全局）
    gap: {},                      // 品种开启“双方差距 ≥ GAP_RATIO 倍才提醒”（只管挂单）
    scope: {},                    // 品种的提醒范围："futures" 只期货 / "options" 只期权；不设 = 跟随全局
    follow: false,
    scale: 0,                     // 全局格子档位
    scaleOf: {},                  // 合约 -> 单独设置的档位
    muted: {},                    // 不提醒的合约（"SHFE.bu2702"）或品种（"bu"）
    openSeq: 0,
  };

  // ---------- 工具 ----------
  const decimals = (tick) => ((String(tick).split('.')[1]) || '').length;
  const fmt = (v, tick) => (v == null ? '—' : Number(v).toFixed(decimals(tick)));
  const key = (p, tick) => Number(p).toFixed(decimals(tick));
  const code = (symbol) => symbol.split('.')[1];
  // 日成交量：1 万手以上写成“41.3万”
  const fmtVol = (v) => (v == null || !Number.isFinite(Number(v)) ? '—' : v >= 10000 ? `${(v / 10000).toFixed(1)}万` : String(Math.round(v)));
  const nameOf = (symbol) => src.nameOf(symbol);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const lvColor = (lv) => (lv >= 3 ? 'var(--lv3)' : lv >= 2 ? 'var(--lv2)' : 'var(--lv1)');
  const tradeSide = (s) => (s === 'buy' ? ['主动买', 'buy'] : s === 'sell' ? ['主动卖', 'sell'] : ['方向未知', 'unk']);
  const wallSide = (s) => (s === 'bid' ? ['买挂单', 'buy'] : ['卖挂单', 'sell']);
  const STATUS = { holding: '挂着', eaten: '被吃', pulled: '撤走', out: '移出5档', far: '走远', broken: '破位', moved: '移位' };
  // 生命周期状态（后端 lifecycle.py）：在 / 移（看不见，默认还在）/ 争夺（墙价被吃后）/ 撤单 / 破位
  const LIFE_CLS = { '在': 'holding', '移': 'out', '争夺': 'eaten', '撤单': 'pulled', '破位': 'pulled', '移位': 'pulled' };
  const secs = (n) => (n >= 60 ? `${Math.floor(n / 60)}m${String(n % 60).padStart(2, '0')}s` : `${n}s`);
  // 撤走 / 被吃显示算出来的实际手数（服务端按逐笔成交算），不是原挂单量
  const outcomeLots = (w) => (!w ? null : w.status === 'pulled' ? w.cancelled : w.status === 'eaten' ? w.traded : null);
  const statusChip = (w) => (!w ? '' : w.life ? `<span class="st st-${LIFE_CLS[w.life] || 'holding'}" title="生命周期状态">${w.life}</span>`
    : `<span class="st st-${w.status}">${STATUS[w.status]}${outcomeLots(w) != null ? ` ${outcomeLots(w)}手` : ''}</span>`);

  // ---------- 主题 ----------
  function applyTheme(theme) {
    if (theme === 'light') document.documentElement.dataset.theme = 'light';
    else delete document.documentElement.dataset.theme;
    $('themeBtn').textContent = theme === 'light' ? '夜间' : '白天';
    try { localStorage.setItem('largeOrderTheme', theme); } catch (_) { /* 无痕模式等情况忽略 */ }
  }
  $('themeBtn').onclick = () => applyTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light');
  $('themeBtn').textContent = document.documentElement.dataset.theme === 'light' ? '夜间' : '白天';

  // ---------- 声音 ----------
  // 大挂单（主要关注）：两声，第一声相同，买挂单第二声往上、卖挂单往下；大成交（次要）：低沉的一下鼓点。
  // 级别不改变声音，只响一次。
  let audio;
  function wallChime(t, side) {
    const second = side === 'bid' ? 880 : 494;   // 第一声 659Hz；买挂单升到 880Hz，卖挂单降到 494Hz
    for (const [freq, at, length] of [[659, 0, 0.32], [second, 0.24, 0.45]]) {
      const osc = audio.createOscillator(), gain = audio.createGain();
      osc.type = 'triangle';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, t + at);
      gain.gain.exponentialRampToValueAtTime(0.26, t + at + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + at + length);
      osc.connect(gain).connect(audio.destination);
      osc.start(t + at);
      osc.stop(t + at + length + 0.02);
    }
  }
  // 全市场大单：三声短促高音（和挂单的两声、成交的鼓点都不一样）
  function sweepBell(t) {
    for (const [freq, at] of [[1320, 0], [990, 0.11], [1320, 0.22]]) {
      const osc = audio.createOscillator(), gain = audio.createGain();
      osc.type = 'square';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, t + at);
      gain.gain.exponentialRampToValueAtTime(0.12, t + at + 0.008);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + at + 0.09);
      osc.connect(gain).connect(audio.destination);
      osc.start(t + at);
      osc.stop(t + at + 0.11);
    }
  }

  function tradeDrum(t) {
    // 鼓点：音高从 260Hz 快速落到 90Hz（笔记本喇叭放不出太低的音，所以比真鼓高一些），0.22 秒内衰减完；
    // 开头叠一下很短的 1.2kHz 敲击声，让鼓点在小喇叭上也听得清
    const osc = audio.createOscillator(), gain = audio.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(260, t);
    osc.frequency.exponentialRampToValueAtTime(90, t + 0.14);
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.9, t + 0.004);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
    osc.connect(gain).connect(audio.destination);
    osc.start(t);
    osc.stop(t + 0.24);
    const click = audio.createOscillator(), clickGain = audio.createGain();
    click.type = 'triangle';
    click.frequency.setValueAtTime(1200, t);
    clickGain.gain.setValueAtTime(0.0001, t);
    clickGain.gain.exponentialRampToValueAtTime(0.35, t + 0.002);
    clickGain.gain.exponentialRampToValueAtTime(0.0001, t + 0.03);
    click.connect(clickGain).connect(audio.destination);
    click.start(t);
    click.stop(t + 0.04);
  }
  function beep(type, side) {
    if (!ui.sound) return;
    try {
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      if (type === 'wall') wallChime(audio.currentTime, side);
      else if (type === 'sweep') sweepBell(audio.currentTime);
      else tradeDrum(audio.currentTime);
    } catch (_) { /* 浏览器未允许音频时静默 */ }
  }

  // ---------- 面板坞 ----------
  const panelOf = (symbol) => ui.panels.get(symbol);
  const openCount = () => ui.slots.filter(Boolean).length;
  // 竖占两格：只能由第一行的面板向下占用；被占用的下方格子不放其他面板
  const isTall = (symbol) => !!symbol && !!panelOf(symbol)?.tall;
  const covered = (i) => i >= ui.cols && isTall(ui.slots[i - ui.cols]);
  const isFree = (i) => !ui.slots[i] && !covered(i);
  const usedCells = () => openCount() + ui.slots.filter(isTall).length;
  const rows = () => maxRows;
  const hasFree = () => ui.slots.some((_, i) => isFree(i));

  // 拖动、换格数后检查：不在第一行或下方已被占的面板取消竖占
  function validateTall() {
    ui.slots.forEach((symbol, i) => {
      if (isTall(symbol) && (i >= ui.cols || ui.slots[i + ui.cols])) panelOf(symbol).tall = false;
    });
  }
  const EMPTY = '<div class="slot-empty">空位<br>达到弹出条件的合约<br>会在这里打开订单流</div>';

  function columnCount() {
    return maxCols;
  }

  function layout() {
    const cols = columnCount();
    const capacity = cols * maxRows;
    if (cols !== ui.cols || capacity !== ui.slots.length) {
      // 放不下时先移出最久没报警的未固定面板；列数没变时第一行的面板原位不动，其余按原顺序补进空格
      const open = ui.slots.filter(Boolean);
      const keep = new Set([...open]
        .sort((a, b) => (panelOf(b).pinned - panelOf(a).pinned) || (panelOf(b).lastActivity - panelOf(a).lastActivity))
        .slice(0, capacity));
      const old = ui.slots;
      const sameCols = cols === ui.cols;
      ui.cols = cols;
      ui.slots = new Array(capacity).fill(null);
      const rest = [];
      old.forEach((symbol, i) => {
        if (!symbol || !keep.has(symbol)) return;
        if (sameCols && i < capacity) ui.slots[i] = symbol; else rest.push(symbol);
      });
      for (const symbol of rest) ui.slots[ui.slots.indexOf(null)] = symbol;
      for (const symbol of open.filter((s) => !keep.has(s))) {
        if (panelOf(symbol).pinned) ui.queue.unshift(symbol);
        src.release?.(symbol);
        ui.panels.delete(symbol);
      }
      if (maxRows === 1) for (const panel of ui.panels.values()) panel.tall = false;
      if (!sameCols) compact();   // 只有每行格数变化时才重新排布
    }
    validateTall();
    renderDock();
    fillFromQueue();
  }

  // 只剩一行能装下时，把第二行的面板移到第一行空位，恢复整列高度
  function compact() {
    if (usedCells() > ui.cols) return;
    for (let i = ui.cols; i < ui.slots.length; i++) {
      if (!ui.slots[i]) continue;
      const free = ui.slots.slice(0, ui.cols).indexOf(null);
      if (free >= 0) { ui.slots[free] = ui.slots[i]; ui.slots[i] = null; }
    }
  }

  // 面板从 DOM 摘下再挂回时浏览器会清零滚动位置：同样行数时恢复原位置，行数变化（高度变化）时重新居中
  function renderDock() {
    const r = rows();
    const resized = r !== ui.renderedRows || ui.cols !== ui.renderedCols;
    const kept = new Map();
    for (const panel of ui.panels.values()) kept.set(panel, panel.el.querySelector('.ofp-scroll').scrollTop);
    dock.style.setProperty('--cols', ui.cols);
    dock.style.setProperty('--rows', r);
    dock.classList.toggle('two-rows', r >= 2);
    dock.innerHTML = '';
    ui.slots.slice(0, ui.cols * r).forEach((symbol, i) => {
      if (covered(i)) return;
      const slot = document.createElement('div');
      slot.className = 'slot';
      slot.dataset.index = i;
      slot.style.gridColumn = String((i % ui.cols) + 1);
      slot.style.gridRow = isTall(symbol) ? '1 / span 2' : String(Math.floor(i / ui.cols) + 1);
      if (symbol) slot.appendChild(panelOf(symbol).el);
      else slot.innerHTML = EMPTY;
      dock.appendChild(slot);
    });
    for (const symbol of ui.slots) {
      if (!symbol) continue;
      const panel = panelOf(symbol);
      panel.el.classList.toggle('tall', !!panel.tall);
      if (resized || panel.tallChanged) panel.needScroll = true;
      panel.tallChanged = false;
      if (resized || panel.needScroll) continue;
      if (kept.has(panel)) panel.el.querySelector('.ofp-scroll').scrollTop = kept.get(panel);
    }
    ui.renderedRows = r;
    ui.renderedCols = ui.cols;
  }

  // 排序只决定新面板放哪个空格，已打开的面板不动：
  // 按“品种（左侧列表顺序）→ 日成交（大到小）”找出应排在它前面的面板，放进其后的第一个空格；
  // 其后没有空格就放进离它最近的空格。第一行有空格时只在第一行里选，避免无谓地分成两行。
  function productRank(symbol) {
    const list = src.products();
    const head = symbol.split('.')[1].replace(/\d.*$/, '');
    const i = list.findIndex((p) => p.contracts.some((c) => c.symbol === symbol) || head === p.code);
    return i < 0 ? list.length : i;
  }

  function freeIndex(symbol, manual) {
    const free = ui.slots.map((_, i) => i).filter((i) => isFree(i));
    const firstRow = free.filter((i) => i < ui.cols);
    const pool = firstRow.length ? firstRow : free;
    if (pool.length) {
      const vol = (s) => src.market(s).day_volume || 0;
      const before = (s) => productRank(s) < productRank(symbol)
        || (productRank(s) === productRank(symbol) && vol(s) >= vol(symbol));
      const anchor = Math.max(-1, ...ui.slots.map((s, i) => (s && before(s) ? i : -1)));
      const after = pool.find((i) => i > anchor);
      return after !== undefined ? after : pool[pool.length - 1];
    }
    // 被竖占面板盖住的下方格子是空的（没有面板），不能当顶替对象
    if (!manual) return -1;
    const candidates = ui.slots.map((s, i) => [panelOf(s), i]).filter(([p]) => p && !p.pinned && !p.manual);
    if (!candidates.length) return -1;
    candidates.sort((a, b) => (a[0].manual - b[0].manual) || (a[0].lastActivity - b[0].lastActivity));
    const [victim, index] = candidates[0];
    src.release?.(victim.symbol);
    ui.panels.delete(victim.symbol);
    ui.slots[index] = null;   // 被顶替的若是竖占面板，下方格子随之空出
    return index;
  }

  function openPanel(symbol, { alert = null, manual = false } = {}) {
    // 面板记着却不在任何可见格子里（被盖住的格子等）：丢掉重新放，避免“有声音、没面板”
    const at = ui.slots.indexOf(symbol);
    if (panelOf(symbol) && (at < 0 || covered(at))) {
      console.warn('面板不在可见格子里，重新放置', symbol, at);
      ui.panels.delete(symbol);
      if (at >= 0) ui.slots[at] = null;
    }
    const existing = panelOf(symbol);
    if (existing) {
      if (alert) {

        existing.count += 1;
        existing.alert = alert;
        existing.anchor = alert.price;
        existing.focus = alert.price;
        existing.needScroll = true;
        existing.lastActivity = Date.now();
        flash(existing);
      } else if (manual) {
        existing.manual = true;
        flash(existing);
      }
      markSymbolRead(symbol);
      paintPanel(existing);
      return existing;
    }
    const index = freeIndex(symbol, manual);
    if (index < 0) {
      if (manual && !ui.queue.includes(symbol)) ui.queue.push(symbol);
      renderPending();
      return null;
    }
    ui.queue = ui.queue.filter((s) => s !== symbol);
    const panel = createPanelAt(symbol, index, alert);
    renderDock();
    paintPanel(panel);
    if (alert) flash(panel);
    markSymbolRead(symbol);
    renderPending();
    return panel;
  }

  function createPanelAt(symbol, index, alert, extra = {}) {
    const market = src.market(symbol);
    const panel = {
      symbol, pinned: false, manual: !alert, count: alert ? 1 : 0, alert,
      anchor: alert ? alert.price : market.last_price, focus: alert ? alert.price : null,
      lastActivity: Date.now(), opened: ++ui.openSeq, hover: false, needScroll: true, ...extra,
    };
    panel.el = buildPanel(panel);
    ui.panels.set(symbol, panel);
    ui.slots[index] = symbol;
    return panel;
  }

  function closePanel(symbol) {
    const index = ui.slots.indexOf(symbol);
    ui.panels.delete(symbol);
    if (src.release) src.release(symbol);
    if (index >= 0) ui.slots[index] = null;   // 空出的格子留给下一个新面板，其他面板不挪动
    renderDock();
    fillFromQueue();
    renderTree();
  }

  function fillFromQueue() {
    while (ui.queue.length && hasFree()) {
      const symbol = ui.queue.shift();
      openPanel(symbol, { manual: true });
    }
    renderPending();
  }

  function flash(panel) {
    panel.el.classList.remove('flash');
    void panel.el.offsetWidth;
    panel.el.classList.add('flash');
    // 闪一次后移除；用定时器而不是 animationend（页面在后台时动画暂停，事件不会来）
    clearTimeout(panel.flashTimer);
    panel.flashTimer = setTimeout(() => panel.el.classList.remove('flash'), 1700);
    // 光圈出来时顶部标签里的文字像弹性绳一样被拉下来、放大突出合约名称，再弹回原位（标签框不动）
    const grip = panel.el.querySelector('.ofp-grip');
    grip.classList.remove('pull');
    void grip.offsetWidth;
    grip.classList.add('pull');
    clearTimeout(panel.pullTimer);
    panel.pullTimer = setTimeout(() => grip.classList.remove('pull'), 1900);
  }

  const PIN_SVG = '<svg width="10" height="10" viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M10.5 1 15 5.5l-1.4 1.4-.9-.4-2.6 2.6.4 3.3-1.4 1.4L6.5 11 2.4 15.1 1 15l-.1-.1 4.1-4.4L2.2 7.9l1.4-1.4 3.3.4 2.6-2.6-.4-.9z"/></svg>';

  function buildPanel(panel) {
    const el = document.createElement('div');
    el.className = 'ofp';
    el.innerHTML = `
      <div class="ofp-grip" draggable="true" title="拖到其他格子可移动或互换"><em class="gt">${esc(code(panel.symbol))} <span>${esc(nameOf(panel.symbol))}</span></em><b class="ofp-count" hidden></b></div>
      <div class="ofp-tools">
        <button class="pin" type="button" aria-pressed="false" title="固定：不会被顶替、不会自动收起" aria-label="固定">${PIN_SVG}</button>
        <button class="x" type="button" title="关闭" aria-label="关闭">×</button>
      </div>
      <div class="ofp-info"></div>
      <div class="ofp-scroll"><table><thead><tr><th>买挂单</th><th class="price-head">价格</th><th>卖挂单</th><th title="最新一笔成交（Tick 逐笔），显示在它成交的价位">当前</th><th>5分钟成交</th></tr></thead><tbody></tbody></table></div>
      <div class="ofp-foot"><span class="ofp-ref"></span><button type="button" data-act="alert">提醒价</button><button type="button" data-act="center">当前价</button></div>
      <div class="ofp-timer"><i></i></div>
      <div class="ofp-edge top" title="点击：向上延长一格 / 已占两格时收回上半格"></div>
      <div class="ofp-edge bottom" title="点击：向下延长一格 / 已占两格时收回下半格"></div>`;
    el.querySelector('.pin').onclick = () => { panel.pinned = !panel.pinned; panel.lastActivity = Date.now(); paintPanel(panel); };
    el.querySelector('.x').onclick = () => closePanel(panel.symbol);
    el.querySelector('[data-act=center]').onclick = () => centerOnLast(panel);
    el.querySelector('[data-act=alert]').onclick = () => {
      if (!panel.alert) return;
      panel.anchor = panel.alert.price; panel.focus = panel.alert.price; panel.needScroll = true; paintPanel(panel);
    };
    el.querySelector('.ofp-edge.top').onclick = () => clickEdge(panel, 'top');
    el.querySelector('.ofp-edge.bottom').onclick = () => clickEdge(panel, 'bottom');
    el.querySelector('.ofp-grip').addEventListener('contextmenu', (event) => openScaleMenu(event, panel));
    // 跟随：手动滚动（滚轮、触摸、拖滚动条）即暂停，停手 FOLLOW_IDLE_MS 后恢复
    const scroller = el.querySelector('.ofp-scroll');
    const touched = () => { panel.userScrollAt = Date.now(); };
    for (const type of ['wheel', 'touchmove', 'pointerdown']) scroller.addEventListener(type, touched, { passive: true });
    // 手动滚到边缘附近时自动往那个方向多接一段价位，可以一直看下去
    scroller.addEventListener('scroll', () => {
      if (Date.now() - (panel.userScrollAt || 0) > 1500 || panel.anchor == null || panel.el.classList.contains('sparse')) return;
      const rowH = scroller.querySelector('tbody tr')?.offsetHeight || 18;
      const tick = src.market(panel.symbol).price_tick;
      if (scroller.scrollTop < rowH * 6) { panel.anchor += EXTEND_ROWS * tick; panel.shiftRows = EXTEND_ROWS; paintPanel(panel); }
      else if (scroller.scrollTop + scroller.clientHeight > scroller.scrollHeight - rowH * 6) { panel.anchor -= EXTEND_ROWS * tick; panel.shiftRows = -EXTEND_ROWS; paintPanel(panel); }
    }, { passive: true });
    el.addEventListener('mouseenter', () => { panel.hover = true; });
    el.addEventListener('mouseleave', () => { panel.hover = false; panel.lastActivity = Date.now(); });
    return el;
  }

  // 点上 / 下边框：向那个方向延长一格（那边有面板或不在两行模式则不能延长）；
  // 已占两格时点某一边就收回那一边。竖占两格的面板在数据上记在第一行的格子。
  function clickEdge(panel, edge) {
    if (rows() !== 2) { flash(panel); return; }
    panel.placed = true;
    const index = ui.slots.indexOf(panel.symbol);
    if (panel.tall) {
      panel.tall = false;
      if (edge === 'top') { ui.slots[index + ui.cols] = panel.symbol; ui.slots[index] = null; }
    } else if (edge === 'bottom') {
      if (index >= ui.cols || ui.slots[index + ui.cols]) { flash(panel); return; }
      panel.tall = true;
    } else {
      if (index < ui.cols || ui.slots[index - ui.cols]) { flash(panel); return; }
      ui.slots[index - ui.cols] = panel.symbol;
      ui.slots[index] = null;
      panel.tall = true;
    }
    panel.tallChanged = true;
    renderDock();
  }

  function centerOnLast(panel) {
    panel.anchor = src.market(panel.symbol).last_price;
    panel.focus = null;
    panel.needScroll = true;
    paintPanel(panel);
  }

  // 胜率行（按品种汇总，期货、期权分开）：比例总显示；样本 ≥ 15 且 ≥ 60% 时追加延续 / 延伸中位数
  const productKey = (symbol) => {
    const c = code(symbol);
    return `${c.replace(/\d.*$/, '')}${/\d[CP-]/.test(c) ? '_opt' : ''}`;
  };
  const WIN_TEXT = {
    trade: ['成交延续', '大成交 5 秒内顺向走到 +1 个价位且没有回弹的比例', '延续'],
    wall: ['挂单守住', '大挂单 20 秒内没被吃、没被撤的比例', '延伸'],
  };
  function winStrip(symbol, kind) {
    const ws = src.winrate ? src.winrate(productKey(symbol), kind) : null;
    const [name, desc, extName] = WIN_TEXT[kind];
    const one = (side, label, cls) => {
      const s = ws?.[side];
      if (!s || !s.n) return `<b class="${cls} dim">${label} —</b>`;
      const ext = s.show && s.ext != null ? ` ${s.ext > 0 ? '+' : ''}${s.ext}` : '';
      return `<b class="${cls}${s.show ? '' : ' dim'}" title="近 24 小时 ${s.n} 次；${desc}${s.n < 15 ? '（样本少于 15 次）' : ''}${s.show ? `；${extName}中位数 ${ext.trim()} 价位` : ''}">${label} ${Math.round(s.win * 100)}%${ext}</b>`;
    };
    return `<span class="wn" title="${desc}（多 = ${kind === 'trade' ? '主动买' : '买挂单'}，空 = ${kind === 'trade' ? '主动卖' : '卖挂单'}）">${name}</span>${one('long', '多', 'buy')}${one('short', '空', 'sell')}`;
  }
  const winRows = (symbol, kinds) => `<div class="ofp-wins">${kinds.map((k) => winStrip(symbol, k)).join('')}</div>`;

  function infoHtml(panel, market) {
    const a = panel.alert, tick = market.price_tick;
    if (panel.manual || !a) {
      return `<div class="ofp-alert"><span class="unk">手动查看</span><span class="rt" style="color:var(--text2)">${fmt(market.last_price, tick)}</span></div>
        ${winRows(panel.symbol, ['wall', 'trade'])}`;
    }
    // 第一行：方向 + 手数 + 时间 + 状态（价格看订单流里标出的格子，不显示倍数）
    if (a.type === 'wall') {
      const w = src.wall(a.wall_id);
      const [label, cls] = wallSide(a.side);
      const size = w ? w.size : a.size;
      const title = `@${fmt(a.price, tick)} · 门槛 ${a.threshold ?? '—'}手${a.opp_max != null ? ` · 提醒那一刻：对面单笔最大 ${a.opp_max} 手；5 档总量 本侧 ${a.own_total} : 对面 ${a.opp_total}` : ''}`;
      return `<div class="ofp-alert" title="${title}"><span class="${cls}">${label}</span><span class="sz ${cls}">${size}手</span>
          <span class="tm" title="已挂多久">${w ? `已挂 ${secs(w.held_sec)}` : a.time.slice(6, 14)}</span>${statusChip(w)}</div>
        ${winRows(panel.symbol, ['wall'])}`;
    }
    const [label, cls] = tradeSide(a.side);
    const title = `@${fmt(a.price, tick)} · 门槛 ${a.threshold ?? '—'}手${a.position ? ` · ${a.position}` : ''}${a.d_oi != null ? ` · 持仓 ${a.d_oi > 0 ? '+' : ''}${a.d_oi}` : ''}`;
    return `<div class="ofp-alert" title="${esc(title)}"><span class="${cls}">${label}</span><span class="sz ${cls}">${a.size}手</span>
        <span class="tm">${a.time.slice(6, 14)}</span>${a.via ? `<span class="tag via">${esc(a.via)}</span>` : ''}${a.tags.map((t) => `<span class="tag">${esc(t)}</span>`).join('')}</div>
      ${winRows(panel.symbol, ['trade'])}`;
  }


  function paintPanel(panel) {
    const el = panel.el;
    const market = src.market(panel.symbol);
    if (panel.anchor == null && market.last_price != null) { panel.anchor = market.last_price; panel.needScroll = true; }
    applyScale(panel);
    // 跟随最新价：未在手动滚动时，锚点始终是最新价；手动滚动过、停手满 3 秒后重新居中
    const idle = Date.now() - (panel.userScrollAt || 0) > FOLLOW_IDLE_MS;
    el.classList.toggle('follow-paused', ui.follow && !idle);
    if (ui.follow && idle && market.last_price != null) {
      if (panel.anchor !== market.last_price || panel.userScrollAt) {
        if (panel.anchor != null && panel.anchor !== market.last_price && !panel.userScrollAt) {
          // 残影：记住价格从哪里移过来，按上移 / 下移画渐隐轨迹，并让阶梯平滑滑过去
          panel.ghost = { from: panel.anchor, to: market.last_price, at: Date.now() };
          panel.slideFrom = panel.anchor;
        }
        panel.anchor = market.last_price;
        panel.focus = null;
        panel.needScroll = true;
        panel.userScrollAt = 0;
      }
    }
    el.classList.toggle('pinned', panel.pinned);
    el.classList.toggle('manual', panel.manual);
    el.classList.toggle('lv3', !!panel.alert && panel.alert.level >= 3);
    el.classList.toggle('fl-wall', !!panel.alert && panel.alert.type === 'wall');
    el.classList.toggle('fl-trade', !!panel.alert && panel.alert.type !== 'wall');
    el.querySelector('.pin').setAttribute('aria-pressed', String(panel.pinned));
    const count = el.querySelector('.ofp-count');
    count.hidden = panel.count < 2;
    count.textContent = `×${panel.count}`;
    el.querySelector('.ofp-info').innerHTML = infoHtml(panel, market);
    const lots = (v) => (v == null ? '学习中' : `${v}手`);
    el.querySelector('.ofp-ref').textContent = `中位 ${lots(market.level_median)} · 常见成交 ${lots(market.reference)}`;
    el.querySelector('[data-act=alert]').hidden = !panel.alert;
    renderLadder(panel, market);
  }

  function renderLadder(panel, market) {
    const tick = market.price_tick;
    const bids = new Map(market.depth.bids.map(([p, s]) => [key(p, tick), s]));
    const asks = new Map(market.depth.asks.map(([p, s]) => [key(p, tick), s]));
    const vol = new Map(market.volume.map((v) => [key(v.price, tick), v]));
    const walls = new Map(market.walls.map((w) => [`${w.side}|${key(w.price, tick)}`, w]));
    // 价格蓝标 = 大挂单所在 / 移出 5 档前所在的位置；撤走、被吃、走远后由后端移除
    const marks = new Map((market.marks || []).map((m) => [key(m.price, tick), m]));
    // 生命周期徽标（和回放页面一致）：空单（卖挂单）的事件放左边的买挂单格，多单（买挂单）的事件放右边的卖挂单格
    // 颜色：出生 = birth；状态（移 争 弹 撤 破）= state；状态里面的事（撑 打 补 吃 攻 移位）= inner
    const lifeTags = new Map();
    for (const t of market.life_tags || []) {
      const k = key(t.price, tick);
      const o = lifeTags.get(k) || { bid: [], ask: [] };
      const list = o[t.side === 'ask' ? 'ask' : 'bid'];
      if (!list.some((x) => x[1] === t.short)) list.push([t.cls, t.short]);
      lifeTags.set(k, o);
    }
    const badge = (list) => (list && list.length ? `<span class="tags">${list.map(([c, x]) => `<span class="tag ${c}">${x}</span>`).join('')}</span>` : '');
    const bestBid = market.depth.bids.length ? market.depth.bids[0][0] : null;
    const bestAsk = market.depth.asks.length ? market.depth.asks[0][0] : null;
    const lastKey = key(market.last_price, tick);
    // 当前列：与 CoinShot 订单流一致，最新一笔成交显示在它实际成交的价位（不一定是当前价那一行）
    const lt = market.last_trade;
    const ltKey = lt ? key(lt.price, tick) : null;
    const ltCls = lt ? ` ${lt.side === 'sell' ? 'sell' : lt.side === 'buy' ? 'buy' : 'unk'}${Date.now() - lt.ts_ms > 3000 ? ' stale' : ''}` : '';
    const ltTitle = lt ? ` title="当前成交 ${lt.size}手（${lt.side === 'sell' ? '主动卖' : lt.side === 'buy' ? '主动买' : '方向未知'}）"` : '';
    const focusKey = panel.focus != null ? key(panel.focus, tick) : null;
    const tradeKey = panel.alert && panel.alert.type === 'trade' && panel.alert.price != null ? key(panel.alert.price, tick) : null;
    let maxVol = 1;
    for (const v of vol.values()) maxVol = Math.max(maxVol, v.buy + v.sell + (v.unknown || 0));
    const pct = (n) => Math.round((n / maxVol) * 100);

    if (panel.anchor == null) { panel.el.querySelector('tbody').innerHTML = ''; return; }
    const anchorSteps = Math.round(panel.anchor / tick);
    // 格子变小时多列一些价位，保证能填满面板
    const scrollerH = panel.el.querySelector('.ofp-scroll').clientHeight || 400;
    const baseHalf = Math.max(LADDER_HALF + 18, Math.ceil(scrollerH / ROW_SCALES[scaleIndex(panel.symbol)].h) + 10);
    // 价位列表：按最小变动价位连续列出锚点上下 half 格；盘口稀疏（远档离得远，如冷门合约）时自动加长到能放下
    // 所有挂单 / 标记（和回放页面一样），只有远到 MAX_HALF 格以外才改为压缩显示：只列有挂单 / 成交 / 蓝标的价位
    const steps = (p) => Math.round(p / tick);
    const bookSteps = [...market.depth.bids, ...market.depth.asks].map(([p]) => steps(p));
    const far = Math.max(0, ...bookSteps.map((k) => Math.abs(k - anchorSteps)),
      ...[...marks.keys()].map((k) => Math.abs(steps(+k) - anchorSteps)));
    const sparse = far + 5 > MAX_HALF;
    // 只加长不缩短（同一个锚点下）：加长时上方多出的行补到滚动位置里，看到的价位不跳
    if (panel.halfAnchor !== anchorSteps) { panel.halfAnchor = anchorSteps; panel.ladderHalf = 0; }
    const half = sparse ? baseHalf : Math.max(baseHalf, far + 5, panel.ladderHalf || 0);
    if (!sparse && panel.ladderHalf && half > panel.ladderHalf) panel.shiftRows = (panel.shiftRows || 0) + half - panel.ladderHalf;
    if (!sparse) panel.ladderHalf = half;
    let ladder;
    if (sparse) {
      const set = new Set([...bookSteps, anchorSteps, ...[...vol.keys()].map((k) => steps(+k)), ...[...marks.keys()].map((k) => steps(+k))]);
      if (lt) set.add(steps(lt.price));
      if (market.last_price != null) set.add(steps(market.last_price));
      ladder = [...set].sort((a, b) => b - a);
    } else {
      ladder = [];
      for (let k = half; k >= -half; k--) ladder.push(anchorSteps + k);
    }
    panel.el.classList.toggle('sparse', sparse);
    const centerIndex = Math.max(0, ladder.indexOf(anchorSteps));
    const rowsHtml = [];
    for (const step of ladder) {
      const price = step * tick;
      const pk = key(price, tick);
      const v = vol.get(pk);
      const total = v ? v.buy + v.sell + (v.unknown || 0) : 0;
      const wb = walls.get(`bid|${pk}`), wa = walls.get(`ask|${pk}`);
      const spread = bestBid != null && bestAsk != null && price > bestBid + tick / 2 && price < bestAsk - tick / 2;
      const g = panel.ghost && Date.now() - panel.ghost.at < GHOST_MS ? panel.ghost : null;
      const lo = g ? Math.min(g.from, g.to) : 0, hi = g ? Math.max(g.from, g.to) : 0;
      const inTrail = g && price >= lo - tick / 2 && price <= hi + tick / 2 && pk !== lastKey;
      const ghostCls = inTrail ? ` ghost ${g.to > g.from ? 'up' : 'down'}` : '';
      const ghostStyle = inTrail ? ` style="animation-delay:-${Date.now() - g.at}ms"` : '';
      const up = market.upper_limit, dn = market.lower_limit;
      const atUp = up != null && Math.abs(price - up) < tick / 2, atDn = dn != null && Math.abs(price - dn) < tick / 2;
      const overUp = up != null && price > up + tick / 2, underDn = dn != null && price < dn - tick / 2;
      const limitCls = atUp || atDn ? ' lim at' : overUp || underDn ? ' lim' : '';
      const limitTitle = atUp ? '涨停价' : atDn ? '跌停价' : overUp ? '涨停价以上，不可成交' : underDn ? '跌停价以下，不可成交' : '';
      // 当日最高价画黄线、最低价画蓝线
      const isHigh = market.day_high != null && Math.abs(price - market.day_high) < tick / 2;
      const isLow = market.day_low != null && Math.abs(price - market.day_low) < tick / 2;
      const cls = [pk === lastKey ? 'cur' : '', spread ? 'spread' : '', pk === focusKey ? 'focus' : '', ghostCls,
        isHigh ? 'day-high' : '', isLow ? 'day-low' : ''].join(' ');
      const wallAttr = (w) => (w ? ` title="${w.symmetric ? '两边平衡（不提醒）· ' : ''}${w.size}手 · 已挂 ${secs(w.held_sec)}"` : '');
      const wallCls = (w) => (w ? (w.symmetric ? ' wall sym' : ' wall') : '');
      const m = marks.get(pk);
      const ENDED = { eaten: '吃', pulled: '撤', out: '出', far: '远', broken: '破', moved: '移' };
      const lt_ = lifeTags.get(pk);
      const markNote = !m ? '' : m.last ? ` · 最近一次：${STATUS[m.status] || m.status}${outcomeLots(m) != null ? ` ${outcomeLots(m)}手` : ''}` : m.status === 'eaten' ? ' · 已被吃，这是被吃的位置' : m.lost ? ' · 已移出5档，这是最后看到的位置' : '';
      const markTitle = m ? `${m.side === 'bid' ? '买' : '卖'}挂单 ${m.size}手 · 已挂 ${secs(m.held_sec)}${markNote}` : '';
      // 被吃后闪一下：用负的动画延迟让每 0.5 秒重绘时动画接着播，不会从头开始
      const eatenAge = m && m.eaten_ms ? Date.now() - m.eaten_ms : null;
      const markFlash = eatenAge != null && eatenAge < 1500 ? ` style="animation-delay:-${Math.max(0, eatenAge)}ms"` : '';
      // 成交列分段：大成交各一段（虚线分隔，按主动方向着色），实线后为小单累计
      let vCell = '>';
      if (total) {
        // 排序：最大那笔的方向排左边一组，另一方向排右边一组；组内从大到小
        const bigs = [...(v.bigs || [])].sort((x, y) => y[0] - x[0]);
        const leadSide = bigs.length && bigs[0][1] === 'sell' ? 'sell' : 'buy';
        const sideOf = (side) => (side === 'sell' ? 'sell' : 'buy');
        bigs.sort((x, y) => (sideOf(x[1]) !== leadSide) - (sideOf(y[1]) !== leadSide) || y[0] - x[0]);
        const bigSum = bigs.reduce((n, [size]) => n + size, 0);
        const small = Math.max(0, total - bigSum);
        // 小单按主动方向拆成买、卖两段（未知方向并入较多的一侧）
        const bigBuy = bigs.filter(([, side]) => side !== 'sell').reduce((n, [size]) => n + size, 0);
        const smallBuy = Math.max(0, Math.min(small, v.buy + (v.buy >= v.sell ? v.unknown || 0 : 0) - bigBuy));
        const smallSell = small - smallBuy;
        // 大成交按方向着色（买绿、卖红）；相邻同方向的深浅交替，便于逐笔分辨
        const segs = bigs.map(([size, side], i) => {
          const dir = side === 'sell' ? 'sell' : 'buy';
          const alt = i > 0 && (bigs[i - 1][1] === 'sell' ? 'sell' : 'buy') === dir && !bigs[i - 1].alt;
          bigs[i].alt = alt;
          return `<b class="seg big ${dir}${alt ? ' alt' : ''}" style="flex:${size}"></b>`;
        }).join('')
          + (small ? `<b class="seg small" style="flex:${small}"></b>` : '');   // 小单统一淡色，突出大单
        const lead = bigs[0];
        const title = `5分钟共 ${total}手${bigs.length ? ` · 大成交 ${bigs.length} 笔（${bigs.map(([size, side]) => `${side === 'sell' ? '卖' : '买'}${size}`).join('、')}）· 其余小单 ${small}手` : ' · 都是小单'}（小单买 ${smallBuy} / 卖 ${smallSell}）`;
        vCell = ` title="${title}"><span class="vbar" style="--w:${pct(total)}%">${segs}</span>`
          + (lead ? `<span class="vbig ${lead[1] === 'sell' ? 'sell' : 'buy'}">${lead[0]}</span>` : '')
          + `<span class="vtot">${total}</span>`;
      }
      rowsHtml.push(`<tr class="${cls}">
        <td class="bid${bids.has(pk) ? ' n' : ''}${wallCls(wb)}"${wallAttr(wb)}>${bids.get(pk) ?? ''}${badge(lt_ && lt_.ask)}</td>
        <td class="p${limitCls}${pk === tradeKey ? ' tmark' : ''}${m ? ` mark${m.lost ? ' lost' : ''}${m.last ? ' last-ended' : ''}${markFlash ? ' eaten' : ''}` : ''}"${m ? ` data-r="${m.last ? ENDED[m.status] || '' : ''}" data-n="${m.last && outcomeLots(m) != null ? outcomeLots(m) : m.size}" title="${markTitle}${m.last && outcomeLots(m) != null ? `（挂 ${m.size} → 剩 ${m.remain ?? 0}，期间成交 ${m.traded ?? 0}）` : ''}"${markFlash}` : limitTitle ? ` title="${limitTitle}"` : ''}${m ? '' : ghostStyle}${pk === tradeKey && !m ? ` title="提醒的大成交 ${panel.alert.size}手在这个价位"` : ''}>${pk}</td>
        <td class="ask${asks.has(pk) ? ' n' : ''}${wallCls(wa)}"${wallAttr(wa)}>${asks.get(pk) ?? ''}${badge(lt_ && lt_.bid)}</td>
        <td class="now${pk === ltKey ? ltCls : ''}"${pk === ltKey ? ltTitle : ''}>${pk === ltKey ? lt.size : ''}</td>
        <td class="v"${vCell}</td>
      </tr>`);
    }
    const tbody = panel.el.querySelector('tbody');
    if (tbody.children.length !== rowsHtml.length || !panel.renderedLadder) {
      tbody.innerHTML = rowsHtml.join('');
    } else {
      for (let i = 0; i < rowsHtml.length; i++) {
        if (panel.renderedLadder[i] !== rowsHtml[i]) tbody.children[i].outerHTML = rowsHtml[i];
      }
    }
    panel.renderedLadder = rowsHtml;
    const scroller = panel.el.querySelector('.ofp-scroll');
    if (panel.shiftRows) {                       // 边缘延伸后保持看到的价位不跳
      scroller.scrollTop += panel.shiftRows * (tbody.children[0]?.offsetHeight || 18);
      panel.shiftRows = 0;
    }
    if (panel.needScroll) {
      panel.needScroll = false;
      const from = panel.slideFrom;
      panel.slideFrom = null;
      requestAnimationFrame(() => {
        const row = tbody.children[centerIndex];
        if (!row) return;
        const target = row.offsetTop - scroller.clientHeight / 2 + row.offsetHeight / 2;
        if (from != null && !sparse) {
          // 先停在旧价位，再平滑滑到新价位：滑动方向就是价格方向
          const offset = Math.round((from - panel.anchor) / tick) * row.offsetHeight;
          scroller.scrollTop = target - offset;
          scroller.scrollTo({ top: target, behavior: 'smooth' });
        } else scroller.scrollTop = target;
      });
    }
  }

  // 自动收起：成交提醒、挂单提醒打开的面板各自设分钟数，0 = 不收（不收的隐藏倒计时条）
  const closeMinutes = (type) => {
    const own = ui.params[`auto_close_${type}_min`];
    return Number(own ?? ui.params.auto_close_min ?? 0) || 0;
  };
  const panelMinutes = (panel) => closeMinutes(panel.alert && panel.alert.type === 'wall' ? 'wall' : 'trade');

  function tickTimers() {
    for (const panel of [...ui.panels.values()]) {
      const limit = panelMinutes(panel) * 60_000;
      panel.el.classList.toggle('keep', limit <= 0);
      if (panel.pinned || panel.manual || limit <= 0) continue;
      if (panel.hover) panel.lastActivity = Date.now();
      const left = limit > 0 ? Math.max(0, 1 - (Date.now() - panel.lastActivity) / limit) : 1;
      panel.el.querySelector('.ofp-timer i').style.setProperty('--left', `${left * 100}%`);
      if (limit > 0 && left <= 0) closePanel(panel.symbol);
    }
  }

  // ---------- 提醒 ----------
  // 不提醒：合约或整个品种被静音、主力提醒关闭时的主力合约、不在品种提醒范围（只期货 / 只期权）内的合约，
  // 提醒只进列表（标“静音”），不弹出、不响、不算未读
  const productCode = (symbol) => symbol.split('.')[1].replace(/\d.*$/, '');
  const contractOf = (symbol) => {
    for (const p of src.products()) {
      const c = p.contracts.find((x) => x.symbol === symbol);
      if (c) return c;
    }
    return null;
  };
  const isMuted = (symbol) => {
    if (ui.muted[symbol] || ui.muted[productCode(symbol)]) return true;
    const c = contractOf(symbol);
    if (!c) return false;
    if (c.main && !ui.mainAlerts) return true;
    const scope = ui.scope[productCode(symbol)];
    return (scope === 'futures' && c.kind !== 'future') || (scope === 'options' && c.kind === 'future');
  };
  // 双方差距：挂单 ≥ 对面单笔最大 × GAP_RATIO，且本侧 5 档总量 ≥ 对面 5 档总量 × GAP_RATIO；旧提醒没有这些数，不过滤
  const GAP_RATIO = 3;
  const gapTooSmall = (a) => a.type === 'wall' && !!ui.gap[productCode(a.symbol)] && a.opp_max != null
    && (a.size < GAP_RATIO * a.opp_max || a.own_total < GAP_RATIO * a.opp_total);
  // 符合成交量：手数 < 合约当日累计成交量 × VOL_RATIO 的提醒不弹出。按提醒到达时的成交量判一次并记下，之后不变
  const VOL_RATIO = 0.005;
  const volLow = (a) => {
    if (a._volLow === undefined) {
      const c = contractOf(a.symbol);
      if (!c || !(c.volume > 0)) return false;      // 还没有成交量：先不判，下次再判
      a._volLow = (a.size || 0) < c.volume * VOL_RATIO;
    }
    return a._volLow;
  };
  const volTooSmall = (a) => ui.volRule && volLow(a);
  const isSilenced = (a) => !!a.silent || !!a.vol_low || isMuted(a.symbol) || gapTooSmall(a) || volTooSmall(a);

  function ingest(alert, live) {
    volLow(alert);
    ui.alerts.unshift(alert);
    if (!ui.pageAlerts || isSilenced(alert)) return;
    if (live) ui.unread.add(alert.id);
    if (live && alert.notify && alert.type === 'sweep') {
      // 全市场大单：多半是没开启监控的品种，没有订单流可看，只进列表 + 响一声，不弹面板
      beep('sweep', alert.side);
      if (contractOf(alert.symbol) && ui.panels.has(alert.symbol)) markSymbolRead(alert.symbol);
      return;
    }
    if (live && alert.notify) {
      const had = ui.panels.has(alert.symbol);
      beep(alert.type, alert.side);
      const panel = openPanel(alert.symbol, { alert });
      // 排查“有声音没面板”：把弹出结果记到服务端 data/client_log.jsonl（临时）
      setTimeout(() => clientLog({
        ev: 'notify', id: alert.id, type: alert.type, symbol: alert.symbol, had,
        result: panel ? (had ? 'existing' : 'opened') : 'list-only',
        slot: ui.slots.indexOf(alert.symbol), inDom: !!panel && document.body.contains(panel.el),
        rect: panel && panel.el.isConnected ? (({ x, y, width, height }) => ({ x, y, width, height }))(panel.el.getBoundingClientRect()) : null,
        cols: ui.cols, maxRows, slots: ui.slots.map((s) => s && code(s)), queue: ui.queue.map(code),
        pinned: [...ui.panels.values()].filter((p) => p.pinned).map((p) => code(p.symbol)),
        tall: [...ui.panels.values()].filter((p) => p.tall).map((p) => code(p.symbol)),
        hidden: document.hidden, view: [innerWidth, innerHeight],
      }), 300);
    } else if (ui.panels.has(alert.symbol)) {
      markSymbolRead(alert.symbol);
    }
  }

  function clientLog(row) {
    if (!src.live) return;
    fetch('/api/clientlog', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(row) }).catch(() => {});
  }
  window.addEventListener('error', (e) => clientLog({ ev: 'error', msg: String(e.message), at: `${e.filename}:${e.lineno}` }));

  function markSymbolRead(symbol) {
    for (const a of ui.alerts) if (a.symbol === symbol) ui.unread.delete(a.id);
  }

  function feedRow(a) {
    const unread = ui.unread.has(a.id) ? ' unread' : '';
    if (a.type === 'sweep') {
      const isWall = a.sweep_kind === 'wall';
      const [label, cls] = isWall ? wallSide(a.side) : tradeSide(a.side);
      return `<div class="a-row lv2${unread}${isSilenced(a) ? ' muted' : ''}" data-id="${a.id}">
        <div class="a-time">${a.time.slice(6, 14)}</div>
        <div class="a-main"><span class="a-type sweep">大单</span><span class="nm">${esc(nameOf(a.symbol))}</span><span class="${cls}">${isWall ? label.slice(0, 2) : (a.side === 'buy' ? '买' : a.side === 'sell' ? '卖' : '?')} ${a.size}手</span>${a.price != null ? ` @${a.price}` : ''}</div>
        <div class="a-ratio">≥${a.threshold}</div>
        <div class="a-sub">全市场 · ${isWall ? '挂单' : '成交'} · 门槛 ${a.threshold}手${a.silent ? ' · 不播报' : a.vol_low ? ` · 未达成交量（需 ${a.vol_floor}手）` : ''}（固定手数，不进胜率）</div>
      </div>`;
    }
    if (a.type === 'wall') {
      const w = src.wall(a.wall_id);
      const [label, cls] = wallSide(a.side);
      const ended = w && w.status !== 'holding' ? ' ended' : '';
      return `<div class="a-row lv${a.level}${unread}${ended}${isSilenced(a) ? ' muted' : ''}" data-id="${a.id}">
        <div class="a-time">${a.time.slice(6, 14)}</div>
        <div class="a-main"><span class="a-type wall">挂单</span><span class="nm">${esc(nameOf(a.symbol))}</span><span class="${cls}">${label.slice(0, 2)} ${a.size}手</span> @${a.price}</div>
        <div class="a-ratio">${a.threshold != null ? `≥${a.threshold}` : `×${a.ratio.toFixed(1)}`}</div>
        <div class="a-sub">${a.stage === 'promote' ? '<span title="滑入的单进入视野时，对面 10 格内没有能和它平衡的单">补弹</span> · ' : ''}${a.threshold != null ? `门槛 ${a.threshold}手` : `${a.stage === 'hold' ? '稳住' : '出现'} · 档位中位 ${a.reference}手`}${w ? ` · 已挂 ${secs(w.held_sec)}` : ''}${statusChip(w)}${a.collecting ? ' · 收集数据中' : ''}${outcomeTag(a)}</div>
      </div>`;
    }
    const [, cls] = tradeSide(a.side);
    return `<div class="a-row lv${a.level}${unread}${isSilenced(a) ? ' muted' : ''}" data-id="${a.id}">
      <div class="a-time">${a.time.slice(6, 14)}</div>
      <div class="a-main"><span class="a-type">成交</span><span class="nm">${esc(nameOf(a.symbol))}</span><span class="${cls}">${a.side === 'buy' ? '买' : a.side === 'sell' ? '卖' : '?'} ${a.size}手</span></div>
      <div class="a-ratio">${a.threshold != null ? `≥${a.threshold}` : `×${a.ratio.toFixed(1)}`}</div>
      <div class="a-sub">${a.threshold != null ? `门槛 ${a.threshold}手` : `R ${a.reference}手`} · ${esc(a.position || '方向推断')}${a.d_oi != null ? ` ${a.d_oi > 0 ? '+' : ''}${a.d_oi}` : ''}${a.via ? `<span class="tag via">${esc(a.via)}</span>` : ''}${a.tags.map((t) => `<span class="tag">${esc(t)}</span>`).join('')}${a.collecting ? ' · 收集数据中' : ''}${outcomeTag(a)}</div>
    </div>`;
  }

  // 提醒到点后的结果：成交 10 秒后结算（延续 +N / 失败原因），挂单 20 秒后结算（守住 延伸 / 被吃 / 撤单）
  function outcomeTag(a) {
    const o = src.outcome ? src.outcome(a.id) : null;
    if (!o || !o.kind) return '';
    if (o.kind === 'trade') {
      if (o.cont5 == null) return '';
      return o.cont5 ? `<span class="oc win" title="5 秒内延续；10 秒内最多顺向 ${o.ext10} 价位">延续 +${o.ext10}</span>`
        : `<span class="oc lose" title="${esc(o.reason || '')}">未延续</span>`;
    }
    if (o.broken) return `<span class="oc lose" title="20 秒内${esc(o.reason)}">${esc(o.reason)}</span>`;
    const ext = o.ext == null ? '' : ` ${o.ext > 0 ? '+' : ''}${o.ext}`;
    return `<span class="oc win" title="20 秒内没被吃、没被撤；距离 ${o.d0 ?? '—'} → ${o.d20 ?? '—'} 价位">守住${ext}</span>`;
  }

  function renderFeed() {
    const f = ui.filter;
    const rows = ui.alerts.filter((a) => f === 'all' || (f === 'unread' ? ui.unread.has(a.id) : a.type === f));
    $('aCount').textContent = `${ui.alerts.length} · 未读 ${ui.unread.size}`;
    const feed = $('feed');
    const top = feed.scrollTop;
    feed.innerHTML = rows.slice(0, 300).map(feedRow).join('') || '<div style="padding:14px;color:var(--text3)">暂无提醒</div>';
    feed.scrollTop = top;
  }

  // ---------- 品种树 ----------
  function renderTree() {
    const products = src.products();
    $('pCount').textContent = `${products.filter((p) => p.enabled).length} 开启`;
    $('tree').innerHTML = products.map((p) => {
      const futures = p.contracts.filter((c) => c.kind === 'future').length;
      const options = p.contracts.length - futures;
      const walls = p.contracts.reduce((n, c) => n + c.walls, 0);
      const alerts = p.contracts.reduce((n, c) => n + c.alert_count, 0);
      const open = ui.expanded.has(p.code) && p.enabled;
      const head = `<div class="p-row${p.enabled ? '' : ' off'}" data-code="${p.code}" aria-expanded="${open}">
          <span class="p-caret">▸</span>
          <div class="p-name"><b>${esc(p.code)}</b>${esc(p.name)} <span>${futures} 合约 · 期权 ${options}</span></div>
          <div class="p-badges">${ui.muted[p.code] ? `<span class="badge mute" data-unmute="${p.code}" title="整个品种已设为不提醒，点击恢复">静</span>` : ''}${p.enabled && walls ? `<span class="badge wall" title="当前大挂单">挂 ${walls}</span>` : ''}${p.enabled && alerts ? `<span class="badge" title="近 12 小时提醒">${alerts}</span>` : ''}</div>
          <button class="switch" type="button" role="switch" aria-checked="${p.enabled}" aria-label="开启 ${esc(p.code)}" data-switch="${p.code}"></button>
        </div>`;
      if (!open) return head;
      const list = p.contracts.map((c) => {
        const kind = c.kind === 'call' ? '<span class="kind call">C</span>' : c.kind === 'put' ? '<span class="kind put">P</span>'
          : c.main ? `<span class="kind main${ui.mainAlerts ? '' : ' off'}"${ui.mainAlerts ? '' : ' title="主力提醒已关闭"'}>主力</span>` : '<span></span>';
        return `<div class="c-row${ui.panels.has(c.symbol) ? ' open' : ''}" data-symbol="${c.symbol}">
          <span class="sym">${esc(code(c.symbol))}</span>${kind}
          <span class="px" title="日成交量（手）；最新价 ${fmt(c.last_price, c.price_tick)}">${fmtVol(c.volume)}</span>
          <span class="thr${c.floor ? ' floor' : ''}" title="当前门槛（手）：大挂单 = 今天挂单峰值 p99；大成交 = 5 × 今天成交 R${c.floor ? '。开盘 10 分钟内或今天样本不足，按 300 手兜底' : ''}">${c.wall_thr != null ? `挂<b>${c.wall_thr}</b> 成<b>${c.trade_thr}</b>` : ''}</span>
          <span class="w">${ui.muted[c.symbol] ? '<span class="badge mute" data-unmute="' + c.symbol + '" title="已设为不提醒，点击恢复">静</span>' : c.walls ? `<span class="badge wall">挂${c.walls}</span>` : ''}</span>
        </div>`;
      }).join('');
      const stage = p.option_stage;
      const noOption = options ? '' : `<div class="c-empty">期权：${stage === 'pending' || stage === 'picking' ? '正在挑选成交最活跃的 C / P…' : '查询结果为空'}</div>`;
      return head + list + noOption;
    }).join('');
  }

  function renderPending() {
    const chip = $('pendingChip');
    chip.classList.toggle('on', ui.queue.length > 0);
    chip.textContent = `待看 ${ui.queue.length}`;
    chip.title = `面板都已固定：${ui.queue.map(nameOf).join('、')}。取消固定或关闭一个面板后自动补位。`;
  }

  function renderParams() {
    const p = ui.params;
    $('paramChips').innerHTML = [
      ['挂单', '当日 p99', '大挂单门槛 = 今天这个合约所有挂单峰值的第 99 百分位；视野内新挂 / 加量且失衡即提醒'],
      ['成交', '5×当日R', '大成交门槛 = 5 × 今天成交切片最大 1% 的中位数'],
      ['兜底', '开盘10分钟 ≥300手', '夜盘 21:00、日盘 09:00 开盘后 10 分钟内，或今天样本不足 200 个时，门槛至少 300 手'], ['自动收起', '', `成交面板 ${closeMinutes('trade') ? `${closeMinutes('trade')} 分钟` : '不收'} · 挂单面板 ${closeMinutes('wall') ? `${closeMinutes('wall')} 分钟` : '不收'}`],
    ].map(([k, v, title]) => `<button class="chip" type="button"${title ? ` title="${title}"` : ''}>${k}${v ? ` <b>${v}</b>` : ''}</button>`).join('');
  }

  $('colsSel').value = maxCols;
  $('rowsSel').innerHTML = ROW_CHOICES.map(n => `<option value="${n}">${n}</option>`).join('');
  $('rowsSel').value = String(maxRows);
  $('rowsSel').addEventListener('change', () => {
    maxRows = +$('rowsSel').value;
    try { localStorage.setItem('largeOrderRows', String(maxRows)); } catch (_) { /* 只影响本次 */ }
    layout();
  });
  $('colsSel').addEventListener('change', () => {
    const input = $('colsSel');
    if (!validCols(input.valueAsNumber)) {
      input.reportValidity();
      input.value = maxCols;
      return;
    }
    maxCols = input.valueAsNumber;
    try { localStorage.setItem('largeOrderCols', String(maxCols)); } catch (_) { /* 只影响本次 */ }
    layout();
  });

  // ---------- 拖动换格：按住面板顶部标签拖到另一格；空格移动，有面板则互换 ----------
  let dragFrom = -1;
  dock.addEventListener('dragstart', (event) => {
    const grip = event.target.closest('.ofp-grip');
    if (!grip) return;
    dragFrom = +grip.closest('.slot').dataset.index;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', String(dragFrom));
    grip.closest('.ofp').classList.add('dragging');
  });
  dock.addEventListener('dragover', (event) => {
    const slot = event.target.closest('.slot');
    if (dragFrom < 0 || !slot) return;
    event.preventDefault();
    for (const s of dock.children) s.classList.toggle('drop', s === slot);
  });
  dock.addEventListener('dragleave', (event) => {
    if (!dock.contains(event.relatedTarget)) for (const s of dock.children) s.classList.remove('drop');
  });
  dock.addEventListener('drop', (event) => {
    const slot = event.target.closest('.slot');
    if (dragFrom < 0 || !slot) return;
    event.preventDefault();
    moveSlot(dragFrom, +slot.dataset.index);
  });
  dock.addEventListener('dragend', () => {
    dragFrom = -1;
    for (const s of dock.children) s.classList.remove('drop');
    for (const panel of ui.panels.values()) panel.el.classList.remove('dragging');
  });

  function moveSlot(from, to) {
    if (from < 0 || to < 0 || from === to) return;
    [ui.slots[from], ui.slots[to]] = [ui.slots[to], ui.slots[from]];
    validateTall();
    renderDock();
  }

  // ---------- 事件 ----------
  $('tree').addEventListener('click', (event) => {
    const un = event.target.closest('[data-unmute]');
    if (un) { delete ui.muted[un.dataset.unmute]; renderTree(); renderFeed(); return; }
    const sw = event.target.closest('[data-switch]');
    if (sw) {
      const product = src.products().find((p) => p.code === sw.dataset.switch);
      const on = !product.enabled;
      if (!on) for (const c of product.contracts) if (ui.panels.has(c.symbol)) closePanel(c.symbol);
      Promise.resolve(src.setEnabled(product.code, on, product.exchange)).then(() => {
        if (on) ui.expanded.add(product.code);
        renderTree();
      });
      return;
    }
    const contract = event.target.closest('.c-row');
    if (contract) {
      openPanel(contract.dataset.symbol, { manual: true });
      renderTree();
      return;
    }
    const row = event.target.closest('.p-row');
    if (!row || row.classList.contains('off')) return;
    if (ui.expanded.has(row.dataset.code)) ui.expanded.delete(row.dataset.code);
    else ui.expanded.add(row.dataset.code);
    renderTree();
  });

  $('picker').addEventListener('submit', (event) => {
    event.preventDefault();
    const text = $('pickerInput').value.trim().toLowerCase();
    const list = src.catalog();
    const hit = list.find((p) => p.code.toLowerCase() === text) || list.find((p) => p.name === text)
      || list.find((p) => p.name.includes(text) || text.includes(p.name));
    const input = $('pickerInput');
    if (!hit) { input.value = ''; input.placeholder = '未找到该品种'; return; }
    input.value = '';
    input.placeholder = `正在开启 ${hit.code}…`;
    Promise.resolve(src.setEnabled(hit.code, true, hit.exchange)).then((result) => {
      input.placeholder = result && result.ok === false ? `开启失败：${result.error}` : '输入品种代码或名称，如 bu / 沥青';
      ui.expanded.add(hit.code);
      renderTree();
    });
  });

  $('feed').addEventListener('click', (event) => {
    const row = event.target.closest('.a-row');
    if (!row) return;
    const alert = ui.alerts.find((a) => a.id === Number(row.dataset.id));
    if (!alert) return;
    if (alert.type === 'sweep' && !contractOf(alert.symbol)) {   // 全市场大单的品种没开启监控：没有订单流可打开
      ui.unread.delete(alert.id);
      renderFeed();
      return;
    }
    const panel = openPanel(alert.symbol, { manual: true });
    if (panel) {
      panel.alert = alert; panel.anchor = alert.price; panel.focus = alert.price; panel.needScroll = true;
      flash(panel);
      paintPanel(panel);
    }
    ui.unread.delete(alert.id);
    renderFeed();
    renderTree();
  });

  $('feedTabs').addEventListener('click', (event) => {
    const tab = event.target.closest('button');
    if (!tab) return;
    ui.filter = tab.dataset.f;
    for (const b of $('feedTabs').children) b.setAttribute('aria-selected', String(b === tab));
    renderFeed();
  });

  $('followBtn').onclick = () => {
    ui.follow = !ui.follow;
    $('followBtn').setAttribute('aria-pressed', String(ui.follow));
    if (ui.follow) for (const panel of ui.panels.values()) { panel.userScrollAt = 0; centerOnLast(panel); }
  };

  // ---------- 格子比例 ----------
  const scaleIndex = (symbol) => (symbol in ui.scaleOf ? ui.scaleOf[symbol] : ui.scale);
  function applyScale(panel) {
    const level = ROW_SCALES[scaleIndex(panel.symbol)];
    if (panel.el.style.getPropertyValue('--row-h') === `${level.h}px`) return;
    panel.el.style.setProperty('--row-h', `${level.h}px`);
    panel.el.style.setProperty('--row-font', `${level.f}px`);
    panel.el.classList.toggle('own-scale', panel.symbol in ui.scaleOf);
    panel.needScroll = true;
  }
  // 全局格子比例：顶栏控件已去掉，统一用右键面板标签里的“全部改成这个比例”调整
  function renderScale() {
    for (const panel of ui.panels.values()) { applyScale(panel); paintPanel(panel); }
  }

  // 右键面板标签：单独设置这个合约的格子大小（“跟随全局”取消单独设置）
  let scaleMenu = null;
  function closeScaleMenu() { scaleMenu?.remove(); scaleMenu = null; }
  function openScaleMenu(event, panel) {
    event.preventDefault();
    closeScaleMenu();
    scaleMenu = document.createElement('div');
    scaleMenu.className = 'scale-menu';
    const show = () => {
      const own = panel.symbol in ui.scaleOf;
      scaleMenu.innerHTML = `<div class="sm-title">${esc(nameOf(panel.symbol))}</div>
        <div class="sm-row"><span>格子</span><button type="button" data-step="1">−</button>
        <b>${Math.round((ROW_SCALES[scaleIndex(panel.symbol)].h / ROW_SCALES[0].h) * 100)}%</b>
        <button type="button" data-step="-1">+</button></div>
        <button type="button" class="sm-reset" data-reset ${own ? '' : 'disabled'}>${own ? '跟随全局' : '正在跟随全局'}</button>
        <button type="button" class="sm-reset" data-all>全部改成这个比例</button>
        <div class="sm-sep"></div>
        <label class="sm-check"><input type="checkbox" data-mute="${panel.symbol}" ${ui.muted[panel.symbol] ? 'checked' : ''}> ${esc(code(panel.symbol))} 不提醒</label>
        <label class="sm-check"><input type="checkbox" data-mute="${productCode(panel.symbol)}" ${ui.muted[productCode(panel.symbol)] ? 'checked' : ''}> 整个品种 ${esc(productCode(panel.symbol))} 不提醒</label>
        <div class="sm-sep"></div>
        <div class="sm-label">${esc(productCode(panel.symbol))} 提醒范围</div>
        <div class="sm-seg">${[['', '跟随全局'], ['futures', '只期货'], ['options', '只期权']].map(([v, t]) =>
          `<button type="button" data-scope="${v}" aria-pressed="${(ui.scope[productCode(panel.symbol)] || '') === v}">${t}</button>`).join('')}</div>
        <label class="sm-check" title="挂单 ≥ 对面单笔最大的 ${GAP_RATIO} 倍，且本侧 5 档总量 ≥ 对面 5 档总量的 ${GAP_RATIO} 倍才弹出；否则只进列表"><input type="checkbox" data-gap="${productCode(panel.symbol)}" ${ui.gap[productCode(panel.symbol)] ? 'checked' : ''}> 双方差距 ≥${GAP_RATIO} 倍才提醒</label>`;
    };
    show();
    scaleMenu.addEventListener('click', (e) => {
      const step = Number(e.target.dataset?.step);
      if (step) ui.scaleOf[panel.symbol] = Math.min(ROW_SCALES.length - 1, Math.max(0, scaleIndex(panel.symbol) + step));
      else if ('reset' in (e.target.dataset || {})) delete ui.scaleOf[panel.symbol];
      else if ('all' in (e.target.dataset || {})) {
        ui.scale = scaleIndex(panel.symbol);   // 这个面板的比例设为全局，其余面板都跟随
        ui.scaleOf = {};
        renderScale();
      } else if (e.target.dataset?.scope != null) {
        const pc = productCode(panel.symbol);
        if (e.target.dataset.scope) ui.scope[pc] = e.target.dataset.scope; else delete ui.scope[pc];
        renderFeed();
        show();
        return;
      } else if (e.target.dataset?.gap) {
        if (e.target.checked) ui.gap[e.target.dataset.gap] = true; else delete ui.gap[e.target.dataset.gap];
        renderFeed();
        return;
      } else if (e.target.dataset?.mute) {
        if (e.target.checked) ui.muted[e.target.dataset.mute] = true; else delete ui.muted[e.target.dataset.mute];
        renderTree();
        renderFeed();
        return;
      } else return;
      applyScale(panel);
      paintPanel(panel);
      show();
    });
    scaleMenu.addEventListener('contextmenu', (e) => e.preventDefault());
    document.body.append(scaleMenu);
    scaleMenu.style.left = `${Math.min(event.clientX, innerWidth - scaleMenu.offsetWidth - 4)}px`;
    scaleMenu.style.top = `${Math.min(event.clientY + 6, innerHeight - scaleMenu.offsetHeight - 4)}px`;
  }
  document.addEventListener('pointerdown', (e) => { if (scaleMenu && !scaleMenu.contains(e.target)) closeScaleMenu(); }, true);

  // ---------- 胜率表 ----------
  let statsRange = 'recent';
  function renderStats() {
    if (!$('statsPop').classList.contains('on')) return;
    const data = src.winrates ? src.winrates(statsRange) || {} : {};
    const cell = (s, cls) => {
      if (!s || !s.n) return `<td class="${cls}">—</td><td class="n">0</td><td>—</td>`;
      const ext = s.ext == null ? '—' : `${s.ext > 0 ? '+' : ''}${s.ext}`;
      return `<td class="${cls}"><b class="${s.win >= 0.6 ? 'win' : 'lose'}">${Math.round(s.win * 100)}%</b></td>`
        + `<td class="n${s.n < 15 ? ' few' : ''}">${s.n}</td><td${s.show ? '' : ' class="dim"'}>${ext}</td>`;
    };
    const rank = (key) => {
      const i = src.products().findIndex((p) => p.code === key.replace(/_opt$/, ''));
      return (i < 0 ? 999 : i) * 2 + (key.endsWith('_opt') ? 1 : 0);
    };
    const rows = Object.entries(data).sort((a, b) => rank(a[0]) - rank(b[0])).map(([key, st]) => `<tr>
        <td class="sym">${esc(key.replace(/_opt$/, ''))}<span>${key.endsWith('_opt') ? '期权' : '期货'}</span></td>
        ${cell(st.trade?.long, 'long')}${cell(st.trade?.short, 'short')}${cell(st.wall?.long, 'long')}${cell(st.wall?.short, 'short')}
      </tr>`).join('');
    $('statsBody').innerHTML = rows ? `<table>
      <thead><tr><th rowspan="2">品种</th><th colspan="6">大成交 5 秒延续</th><th colspan="6">大挂单 20 秒守住</th></tr>
      <tr><th class="long">多</th><th>样本</th><th>延续</th><th class="short">空</th><th>样本</th><th>延续</th>
          <th class="long">多</th><th>样本</th><th>延伸</th><th class="short">空</th><th>样本</th><th>延伸</th></tr></thead><tbody>${rows}</tbody></table>`
      : '<div class="sp-empty">还没有结算完的提醒（成交 10 秒、挂单 20 秒后结算）</div>';
  }
  // 调试记录：按下开始、再按停止（只在实时数据下显示）
  function renderRec() {
    const btn = $('recBtn');
    const rec = src.recording ? src.recording() : null;
    btn.hidden = !src.setRecording;
    if (!rec) return;
    const codes = rec.codes || [];
    const scope = codes.length ? `只记录 ${codes.join('、')}` : '记录全部开启的品种';
    btn.setAttribute('aria-pressed', String(!!rec.on));
    btn.classList.toggle('rec-on', !!rec.on);
    btn.textContent = (rec.on ? `记录中 ${rec.events}` : '记录') + (codes.length ? ` ·${codes.length}种` : '');
    btn.title = (rec.on ? `正在记录：事件 data/records/${rec.file}（${rec.since} 开始，${rec.events} 条）；订单流逐帧 data/flow/${rec.flow?.file || ''}（${rec.flow?.rows ?? 0} 行，${rec.flow?.mb ?? 0}MB）；再按停止`
      : `调试记录：按下开始把大挂单 / 大成交的事件写入 data/records/、订单流逐帧（5 档变化与逐笔成交）写入 data/flow/，再按停止${rec.file ? `。上一次：${rec.file}` : ''}`)
      + `。${scope}；右键选择记录哪些品种`;
  }
  $('recBtn').onclick = async () => {
    const rec = src.recording ? src.recording() : null;
    if (src.setRecording) await src.setRecording(!(rec && rec.on));
    renderRec();
  };
  // 右键“记录”：选择只记录哪些品种（一个都不勾 = 全部），记录中途修改立即生效
  $('recBtn').addEventListener('contextmenu', (event) => {
    event.preventDefault();
    if (!src.setRecordCodes) return;
    closeScaleMenu();
    scaleMenu = document.createElement('div');
    scaleMenu.className = 'scale-menu rec-menu';
    const show = () => {
      const picked = new Set((src.recording() || {}).codes || []);
      const list = src.products().filter((p) => p.enabled !== false).map((p) => [p.code, p.name]);
      for (const c of picked) if (!list.some(([k]) => k === c)) list.push([c, '未开启']);   // 已勾选但现在没开启的品种
      scaleMenu.innerHTML = `<div class="sm-title">记录哪些品种</div>
        <label class="sm-check"><input type="checkbox" data-rec-all ${picked.size ? '' : 'checked'}> 全部开启的品种</label>
        <div class="sm-sep"></div>
        ${list.length ? list.map(([c, name]) => `<label class="sm-check"><input type="checkbox" data-rec="${esc(c)}" ${picked.has(c) ? 'checked' : ''}> ${esc(c)} <span class="sm-label">${esc(name || '')}</span></label>`).join('')
          : '<div class="sm-label">还没有开启的品种</div>'}
        <div class="sm-label">一个都不勾 = 全部；记录中修改立即生效</div>`;
    };
    show();
    scaleMenu.addEventListener('change', async (e) => {
      let codes;
      if (e.target.dataset?.recAll !== undefined) codes = [];
      else if (e.target.dataset?.rec) {
        codes = [...scaleMenu.querySelectorAll('input[data-rec]')].filter((x) => x.checked).map((x) => x.dataset.rec);
      } else return;
      await src.setRecordCodes(codes);
      show();
      renderRec();
    });
    scaleMenu.addEventListener('contextmenu', (e) => e.preventDefault());
    document.body.append(scaleMenu);
    scaleMenu.style.left = `${Math.min(event.clientX, innerWidth - scaleMenu.offsetWidth - 4)}px`;
    scaleMenu.style.top = `${Math.min(event.clientY + 6, innerHeight - scaleMenu.offsetHeight - 4)}px`;
  });

  $('statsBtn').onclick = () => {
    const pop = $('statsPop');
    pop.classList.toggle('on');
    const rect = $('statsBtn').getBoundingClientRect();
    pop.style.top = `${rect.bottom + 6}px`;
    pop.style.left = `${Math.max(8, rect.right - pop.offsetWidth)}px`;
    renderStats();
  };
  $('statsClose').onclick = () => $('statsPop').classList.remove('on');
  $('statsRange').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    statsRange = b.dataset.r;
    for (const x of $('statsRange').children) x.setAttribute('aria-selected', String(x === b));
    renderStats();
  });

  $('mainTagBtn').onclick = () => {
    ui.mainAlerts = !ui.mainAlerts;
    $('mainTagBtn').setAttribute('aria-pressed', String(ui.mainAlerts));
    renderTree();
    renderFeed();
  };
  $('volBtn').onclick = () => {
    ui.volRule = !ui.volRule;
    $('volBtn').setAttribute('aria-pressed', String(ui.volRule));
    renderTree();
    renderFeed();
  };
  $('soundBtn').onclick = () => {
    ui.sound = !ui.sound;
    $('soundBtn').setAttribute('aria-pressed', String(ui.sound));
    $('soundBtn').textContent = ui.sound ? '声音 开' : '声音 关';
  };
  $('closeAllBtn').onclick = () => {
    for (const panel of [...ui.panels.values()]) if (!panel.pinned) closePanel(panel.symbol);
  };
  $('simWallBtn').onclick = () => { src.simulateWall(); poll(); };
  $('simTradeBtn').onclick = () => { src.simulateTrade(null, +(ui.params.trade_notify_ratio + Math.random() * 14).toFixed(2)); poll(); };

  // Esc 与 CoinShot 订单流一致：所有面板回到当前成交价；关闭只能手动
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.repeat) return;
    const tag = String(event.target?.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || event.target?.isContentEditable) return;
    if ($('paramPop').classList.contains('on')) return $('paramPop').classList.remove('on');
    for (const panel of ui.panels.values()) centerOnLast(panel);
  });

  const FIELDS = [['pWallSpread', 'wall_max_spread_ticks'], ['pAutoTrade', 'auto_close_trade_min'], ['pAutoWall', 'auto_close_wall_min']];
  $('paramChips').addEventListener('click', (event) => {
    if (!event.target.closest('.chip')) return;
    const rect = $('paramChips').getBoundingClientRect();
    const pop = $('paramPop');
    pop.style.left = `${Math.max(8, Math.min(rect.left, innerWidth - 290))}px`;
    pop.style.top = `${rect.bottom + 6}px`;
    for (const [id, name] of FIELDS) $(id).value = ui.params[name];
    $('pAutoTrade').value = closeMinutes('trade');
    $('pAutoWall').value = closeMinutes('wall');
    pop.classList.add('on');
  });
  $('pCancel').onclick = () => $('paramPop').classList.remove('on');
  $('pSave').onclick = () => {
    for (const [id, name] of FIELDS) {
      const raw = $(id).value.trim();
      const value = Number(raw);
      if (raw !== '' && Number.isFinite(value) && value >= 0) ui.params[name] = value;   // 留空保持原值
    }
    Object.assign(src.params, ui.params);
    if (src.saveParams) src.saveParams(ui.params);
    else try { localStorage.setItem(PARAMS_KEY, JSON.stringify(ui.params)); } catch (_) { /* 只影响本次 */ }
    $('paramPop').classList.remove('on');
    renderParams();
  };

  // ---------- 刷新后恢复：面板位置、固定、竖占两格、声音、提醒筛选、展开的品种（存本机浏览器） ----------
  const LAYOUT_KEY = `largeOrderLayout:${src.live ? 'live' : 'mock'}`;
  const pageKey = LAYOUT_KEY + ':pages';
  let pages = ['页面 1'], page = 0;
  try {
    const saved = JSON.parse(localStorage.getItem(pageKey));
    if (saved?.names?.length && saved.names[saved.active]) {
      pages = saved.names;
      page = saved.active;
    }
  } catch (_) {}
  const keyFor = i => i ? LAYOUT_KEY + ':' + i : LAYOUT_KEY;
  const layoutKey = () => keyFor(page);
  function setPageAlerts(enabled) {
    ui.pageAlerts = enabled;
    $('pageAlerts').setAttribute('aria-pressed', String(enabled));
    $('pageAlerts').textContent = enabled ? '提醒 开' : '提醒 关';
  }
  setPageAlerts(true);
  $('pageAlerts').onclick = () => { setPageAlerts(!ui.pageAlerts); saveLayout(); };
  $('deletePage').onclick = () => {
    if (pages.length < 2 || !confirm('删除「' + pages[page] + '」及其面板布局？')) return;
    const removed = page;
    switchPage(page > 0 ? page - 1 : 1);
    for (let i = removed; i < pages.length - 1; i++) {
      const value = localStorage.getItem(keyFor(i + 1));
      if (value === null) localStorage.removeItem(keyFor(i));
      else localStorage.setItem(keyFor(i), value);
    }
    localStorage.removeItem(keyFor(pages.length - 1));
    pages.splice(removed, 1);
    if (page > removed) page--;
    savePages();
    drawPages();
  };
  function drawPages() {
    $('deletePage').disabled = pages.length < 2;
    $('workPages').replaceChildren(...pages.map((name, i) => {
      const btn = document.createElement('button');
      btn.className = 'tb-btn';
      btn.textContent = name;
      if (i === page) btn.setAttribute('aria-current', 'page');
      btn.onclick = () => switchPage(i);
      return btn;
    }));
  }
  function savePages() {
    try { localStorage.setItem(pageKey, JSON.stringify({names: pages, active: page})); } catch (_) {}
  }
  function switchPage(i) {
    if (page === i) return;
    saveLayout();
    for (const symbol of ui.panels.keys()) src.release?.(symbol);
    ui.panels.clear();
    ui.slots.fill(null);
    ui.queue = [];
    page = i;
    setPageAlerts(true);
    savedLayout = '';
    restoreLayout();
    renderDock();
    renderTree();
    renderPending();
    savePages();
    drawPages();
  }
  $('addPage').onclick = () => {
    const name = prompt('新页面名称', '页面 ' + (pages.length + 1))?.trim();
    if (!name) return;
    pages.push(name);
    switchPage(pages.length - 1);
  };
  let savedLayout = '';
  function saveLayout() {
    const panels = {};
    for (const p of ui.panels.values()) panels[p.symbol] = { pinned: p.pinned, tall: !!p.tall, manual: p.manual, placed: !!p.placed };
    const text = JSON.stringify({ cols: ui.cols, slots: ui.slots, panels, pageAlerts: ui.pageAlerts, sound: ui.sound, mainAlerts: ui.mainAlerts, volRule: ui.volRule, scope: ui.scope, gap: ui.gap, follow: ui.follow, scale: ui.scale, scaleOf: ui.scaleOf, muted: ui.muted, filter: ui.filter, expanded: [...ui.expanded] });
    if (text === savedLayout) return;
    savedLayout = text;
    try { localStorage.setItem(layoutKey(), text); } catch (_) { /* 无痕模式等：只是刷新后不恢复 */ }
  }

  function restoreLayout() {
    let saved;
    try { saved = JSON.parse(localStorage.getItem(layoutKey()) || 'null'); } catch (_) { saved = null; }
    if (!saved) return false;
    setPageAlerts(saved.pageAlerts !== false);
    ui.sound = saved.sound !== false;
    ui.mainAlerts = saved.mainAlerts !== false;
    ui.scope = saved.scope && typeof saved.scope === 'object' ? saved.scope : {};
    ui.gap = saved.gap && typeof saved.gap === 'object' ? saved.gap : {};
    $('mainTagBtn').setAttribute('aria-pressed', String(ui.mainAlerts));
    ui.volRule = !!saved.volRule;
    $('volBtn').setAttribute('aria-pressed', String(ui.volRule));
    ui.follow = !!saved.follow;
    $('followBtn').setAttribute('aria-pressed', String(ui.follow));
    ui.scale = Math.min(ROW_SCALES.length - 1, Math.max(0, Number(saved.scale) || 0));
    ui.scaleOf = saved.scaleOf && typeof saved.scaleOf === 'object' ? saved.scaleOf : {};
    ui.muted = saved.muted && typeof saved.muted === 'object' ? saved.muted : {};
    renderScale();
    $('soundBtn').setAttribute('aria-pressed', String(ui.sound));
    $('soundBtn').textContent = ui.sound ? '声音 开' : '声音 关';
    if (saved.filter) {
      ui.filter = saved.filter;
      for (const b of $('feedTabs').children) b.setAttribute('aria-selected', String(b.dataset.f === ui.filter));
    }
    if (Array.isArray(saved.expanded)) ui.expanded = new Set(saved.expanded);
    // 只恢复仍在监控中的品种的合约；列数变了就按原顺序重新排
    const products = src.products().filter((p) => p.enabled !== false);
    const known = (symbol) => products.some((p) => p.contracts.some((c) => c.symbol === symbol)
      || symbol.split('.')[1].replace(/\d.*$/, '') === p.code);
    const list = (saved.slots || []).map((symbol, i) => [symbol, i]).filter(([symbol]) => symbol && known(symbol));
    const sameCols = saved.cols === ui.cols;
    let next = 0;
    for (const [symbol, i] of list) {
      let index = sameCols ? i : next++;
      if (index >= ui.slots.length || ui.slots[index]) continue;
      const opts = (saved.panels || {})[symbol] || {};
      const alert = opts.manual ? null : ui.alerts.find((a) => a.symbol === symbol && a.level >= 2) || null;
      const panel = createPanelAt(symbol, index, alert, { pinned: !!opts.pinned, tall: !!opts.tall && sameCols, placed: !!opts.placed && sameCols });
      if (opts.manual || !alert) panel.manual = true;
    }
    validateTall();
    renderDock();
    for (const panel of ui.panels.values()) paintPanel(panel);
    return true;
  }

  // ---------- 主循环 ----------
  function poll(initial = false) {
    const fresh = src.alertsAfter(ui.lastId);
    for (const alert of fresh) {
      ui.lastId = Math.max(ui.lastId, alert.id);
      ingest(alert, !initial && !alert.replay);
    }
    if (fresh.length) renderFeed();
  }

  // 模拟模式的参数存本机浏览器；实时模式以服务端 data/settings.json 为准
  const PARAMS_KEY = 'largeOrderParams:mock';
  function init() {
  if (!src.live) {
    try { Object.assign(src.params, JSON.parse(localStorage.getItem(PARAMS_KEY) || '{}')); } catch (_) { /* 用默认参数 */ }
  }
  ui.params = { ...src.params };
  if (src.live) for (const id of ['simWallBtn', 'simTradeBtn']) $(id).hidden = true;
  $('catalogList').innerHTML = src.catalog().map((p) => `<option value="${p.code}">${p.name} · ${p.exchange}</option>`).join('');
  renderParams();
  renderTree();
  layout();
  poll(true);
  drawPages();
  const restored = restoreLayout();
  if (!src.live && !restored && page === 0) demo();
  renderFeed();
  renderTree();
  renderConn();
  renderRec();

  if (src.live) addEventListener('largeorder-alerts', () => poll());
  else setInterval(poll, 150);
  // 实时：有新行情的面板立即重绘；每 0.5 秒全部重绘一次（变淡、计时等按时间变化的显示）
  if (src.rev) {
    setInterval(() => {
      for (const panel of ui.panels.values()) {
        const rev = src.rev(panel.symbol);
        if (rev !== panel.rev) { panel.rev = rev; paintPanel(panel); }
      }
    }, 100);
  }
  setInterval(() => { for (const panel of ui.panels.values()) paintPanel(panel); }, 500);
  setInterval(() => { renderTree(); renderFeed(); renderConn(); renderStats(); renderRec(); saveLayout(); }, 1000);
  addEventListener('pagehide', saveLayout);
  setInterval(tickTimers, 1000);
  new ResizeObserver(layout).observe(dock);
  }

  $('dataBtn').textContent = src.live ? '数据 实时' : '数据 模拟';
  $('dataBtn').onclick = () => {
    const url = new URL(location.href);
    if (src.live) url.searchParams.set('mock', ''); else url.searchParams.delete('mock');
    location.href = url.toString().replace('mock=', 'mock');
  };

  function renderConn() {
    const status = src.status ? src.status() : { connected: true, error: '' };
    $('connText').textContent = !src.live ? '模拟数据' : status.connected ? (status.error ? '实时 · 有警告'
      : status.collecting ? '实时 · 早盘收集数据中（到 9:10，只进列表）' : '实时 · TqSdk') : '未连接';
    $('conn').title = status.error || '';
    $('conn').classList.toggle('bad', !!src.live && (!status.connected || !!status.error));
  }

  // 原型演示：开局 6 个面板，展示超过 5 个时的上下两行
  function demo() {
  src.simulateWall('SHFE.bu2611', { side: 'ask', depth: 2, ratio: 24 });
  src.simulateWall('SHFE.au2612', { side: 'bid', depth: 1, ratio: 11 });
  src.simulateTrade('SHFE.ag2612', 9.5);
  poll();
  openPanel('SHFE.bu2701', { manual: true });
  openPanel('SHFE.au2612C900', { manual: true });
  src.simulateWall('SHFE.bu2612', { side: 'bid', depth: 2, ratio: 13 });
  poll();
  const bu = panelOf('SHFE.bu2611');
  if (bu) { bu.pinned = true; paintPanel(bu); }
  }

  Promise.resolve(src.ready).then(init);
})();
