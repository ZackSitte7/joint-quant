// 挂单回放查看页：所有合约一排同步播放（显示逻辑参考 5340 订单流面板），底部挑单与事件
(() => {
  const $ = (id) => document.getElementById(id);
  const ENDFLASH_MS = 1500, GHOST_MS = 900, GHOST_MIN_MS = 80, SLIDE_MAX_SPEED = 4, SLIDE_MAX_STEPS = 20;   // 价格移动残影与平滑滑动（同 5340）
  const MAX_HALF = 400;   // 每边最多连续列这么多格，更远才压缩
  const ROW_H = 14, HALF = 60, PRE_MS = 3000, CHUNK_MS = 60000, TAG_MS = 4000, VOL_MS = 300000, NOW_STALE_MS = 3000, FOLLOW_IDLE_MS = 3000;
  const S = {
    meta: null, t: 0, playing: false, speed: 1, last: 0,
    frames: {}, trades: {}, loadedFrom: 0, loadedTo: 0, fetching: false, seq: 0,
    cols: {}, shown: [], sel: null, list: [], flat: [], wallsBy: {}, renderedAt: 0, logKey: '',
  };
  // 结束口径：价格走远不算结束，只有被吃、价格回来看到撤单、或到收盘
  // 撤单 = 墙价被吃前从峰值撤掉一半以上；支撑 = 价格逼近到一档、大单还在；抗 = 被打的同时减量、没撤到一半；
  // 争夺 = 墙价被吃之后防守方还在补 / 反攻；破位 = 争夺条件全都不满足持续 1 秒
  const FATES = [['ok', '到收盘仍在'], ['破位', '破位'], ['移位', '移位（换了位置，事件结束）'], ['被吃', '被吃（少了一半以上，吃的多）'], ['contest', '进入过争夺（墙价被吃过）'], ['sup', '支撑过（价格逼近到一档、大单还在）'],
    ['far', '走远过（离开 20 格以上）'],
    ['长挂(≥20秒撤)', '长挂(≥20秒撤)'], ['短挂(5-20秒撤)', '短挂(5-20秒撤)'], ['闪单(<5秒撤)', '闪单(<5秒撤)'], ['all', '全部结局']];
  const BIRTHS = ['all', '提醒', '平衡', '滑入', '稀疏'];
  // 事件分三类：出生（出生判定）、弹（弹出 / 补弹）、状态（在：撑 打 补 吃；移：看不见、回来不在 = 撤单；争夺：补 攻；破位）
  const PERSIST_CATS = new Set(['弹·弹出', '弹·补弹', '状态·移', '状态·争夺']);
  const INNER_CATS = new Set(['状态·在·撑', '状态·在·打', '状态·在·补', '状态·在·吃', '状态·争夺·补', '状态·争夺·攻']);
  // 一张单在 t 时刻所在的价位（移位后换到新价位）
  const priceAt = (w, t) => {
    const segs = w.segments || [[w.first_ms, w.price]];
    let p = segs[0][1];
    for (const [ts, price] of segs) { if (ts > t) break; p = price; }
    return p;
  };
  // 一张单在 t 时刻的状态：从时间线往前找最近一次状态变化
  const stateAt = (w, t) => {
    let st = '在';
    for (const [ts, k] of w.timeline) {
      if (ts > t) break;
      if (k.startsWith('移（')) st = '移'; else if (k.startsWith('在') || k === '出现') st = '在'; else if (k.startsWith('争夺')) st = '争';
    }
    return st;
  };
  const FRAME_CATS = new Set(['状态·在·撑', '状态·在·打', '状态·在·补', '状态·在·吃', '状态·争夺·补', '状态·争夺·攻']);
  const CHIP_SKIP = /^(被打|补 |往上打|往下打|支撑|在（)/;   // 详情时间线只列状态类，过程类看事件栏
  const REMEMBER = ['prefix', 'tag', 'wcode', 'fate', 'birth', 'ecode', 'ecat', 'esrc'];
  const SPEEDS = [1, 2, 4, 10, 20, 50];
  // 恢复记住的下拉框选择（选项里有才恢复）
  const restore = (id) => {
    const v = store.get(`rv_${id}`);
    if (v != null && [...$(id).options].some((o) => o.value === v)) $(id).value = v;
  };
  const store = {
    get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* 无痕模式等 */ } },
  };

  const bj = (ts) => {
    const d = new Date(ts + 8 * 3600e3);
    const p = (n, w = 2) => String(n).padStart(w, '0');
    return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}.${p(d.getUTCMilliseconds(), 3)}`;
  };
  const hms = (ts) => bj(ts).slice(0, 8);
  const fmtP = (p, tick) => (tick < 1 ? Number(p).toFixed(1) : String(Math.round(p)));
  const bisectRight = (arr, x, key = (v) => v[0]) => {
    let lo = 0, hi = arr.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (key(arr[m]) <= x) lo = m + 1; else hi = m; }
    return lo;
  };
  const getJSON = (url) => fetch(url).then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); });
  const isOption = (code) => /[CP]\d/.test(code);
  const shortCode = (code) => (isOption(code) ? code.replace(/^[a-z]+\d+/, '') : code.replace(/^[a-z]+/, ''));
  const tickOf = (s) => (S.meta.columns.find((c) => c.symbol === s) || { tick: 1 }).tick;

  // ---------- 载入 ----------
  async function init() {
    const tags = await getJSON('/api/tags');
    $('tag').innerHTML = tags.map((t) => `<option value="${t}">${t.slice(4, 6)}-${t.slice(6, 8)} ${t.slice(9, 11)}:${t.slice(11, 13)} 起</option>`).join('');
    $('fate').innerHTML = FATES.map(([v, n]) => `<option value="${v}">${n}</option>`).join('');
    $('birth').innerHTML = BIRTHS.map((v) => `<option value="${v}">${v === 'all' ? '全部出生判定' : `出生：${v}`}</option>`).join('');
    $('tag').onchange = $('prefix').onchange = loadSession;
    $('far').onchange = () => { store.set(`rv_far_${S.meta.prefix}`, $('far').value); applyColumns(); };
    $('opt').value = store.get('rv_opt') || 'all';
    $('opt').onchange = () => { store.set('rv_opt', $('opt').value); applyColumns(); };
    $('wcode').onchange = $('fate').onchange = $('birth').onchange = renderList;
    $('ecode').onchange = $('ecat').onchange = () => renderLog(S.t, true);
    $('esrc').onchange = () => { buildFlat(); fillCats(); renderLog(S.t, true); };
    // 记住设置：每个下拉框改了就存在本机，刷新后恢复；改完让下拉框失焦，键盘快捷键才不会去改下拉框
    for (const id of REMEMBER) {
      $(id).addEventListener('change', (e) => { store.set(`rv_${id}`, $(id).value); e.target.blur(); });
    }
    for (const id of ['far', 'opt']) $(id).addEventListener('change', (e) => e.target.blur());
    for (const id of ['prefix', 'tag', 'fate', 'birth', 'esrc']) restore(id);
    setSpeed(+store.get('rv_speed') || 1);
    await loadSession();
  }

  async function loadSession() {
    S.playing = false; paintPlay();
    $('status').textContent = '回放计算中…（首次约 20 秒）';
    $('board').innerHTML = ''; $('list').tBodies[0].innerHTML = ''; $('log').innerHTML = '';
    const meta = await getJSON(`/api/session?tag=${$('tag').value}&prefix=${$('prefix').value}`);
    S.meta = meta; S.sel = null;
    buildFlat();
    S.wallsBy = {};
    for (const w of meta.walls) (S.wallsBy[w.symbol] || (S.wallsBy[w.symbol] = [])).push(w);
    // 期货只显示到某个月份（fu 默认到 2706），记在本机
    const futures = meta.columns.filter((c) => !isOption(c.code)).map((c) => c.code);
    const saved = store.get(`rv_far_${meta.prefix}`);
    const def = futures.includes(`${meta.prefix}2706`) ? `${meta.prefix}2706` : futures[0];
    $('far').innerHTML = futures.map((c) => `<option value="${c}">${shortCode(c)}</option>`).join('');
    $('far').value = futures.includes(saved) ? saved : def;
    fillCats();
    applyColumns();
    // 恢复上次的位置：同一时段、同一品种时回到上次选中的单和播放时刻（暂停）
    let pos = null;
    try { pos = JSON.parse(store.get('rv_pos') || 'null'); } catch { pos = null; }
    if (pos && pos.tag === meta.tag && pos.prefix === meta.prefix) {
      const w = pos.wall && meta.walls.find((x) => x.symbol === pos.wall.symbol && x.side === pos.wall.side
        && x.price === pos.wall.price && x.first_ms === pos.wall.first_ms);
      if (w) { select(w); S.pickIdx = pos.pick != null && pos.pick <= S.list.indexOf(w) ? pos.pick : S.list.indexOf(w); }
      await seek(pos.t);
    } else await seek(meta.start);
    $('status').textContent = '';
  }

  // 事件栏的来源：回放口径（默认，和左边列表、格子徽标一致）或实盘记录（对照）
  function buildFlat() {
    const src = $('esrc').value === 'live' ? S.meta.events_live : S.meta.events;
    S.flat = [];
    for (const [s, items] of Object.entries(src)) for (const e of items) S.flat.push({ ...e, s });
    S.flat.sort((a, b) => a.ts - b.ts);
  }
  // 事件类别：大类（全部）+ 细类
  function fillCats() {
    const cats = [...new Set(S.flat.map((e) => e.cat))].sort();
    const groups = [...new Set(cats.map((c) => c.split('·')[0]))];
    const cur = $('ecat').value;
    $('ecat').innerHTML = '<option value="all">全部事件</option>'
      + groups.map((g) => {
        const subs = cats.filter((c) => c.startsWith(`${g}·`));
        const mids = [...new Set(subs.filter((c) => c.split('·').length > 2).map((c) => c.split('·').slice(0, 2).join('·')))];
        const opt = (c, pad) => `<option value="${c}">${pad}${c.split('·').slice(1).join('：')}</option>`;
        return `<option value="${g}">${g}（全部）</option>`
          + subs.filter((c) => c.split('·').length === 2 && !mids.includes(c)).map((c) => opt(c, '　')).join('')
          + mids.map((m) => opt(m, '　') + subs.filter((c) => c.startsWith(`${m}·`)).map((c) => opt(c, '　　')).join('')).join('');
      }).join('');
    if (cur && [...$('ecat').options].some((o) => o.value === cur)) $('ecat').value = cur; else restore('ecat');
  }

  function applyColumns() {
    const far = $('far').value;
    const opt = $('opt').value;            // 期权：all = C 和 P，C / P = 只看一种，none = 不显示
    const optKind = (code) => (/C\d/.test(code) ? 'C' : 'P');
    S.shown = S.meta.columns.filter((c) => (isOption(c.code) ? opt === 'all' || opt === optKind(c.code) : c.code <= far));
    const opts = S.shown.map((c) => `<option value="${c.symbol}">${c.code}</option>`).join('');
    for (const id of ['wcode', 'ecode']) {
      const cur = $(id).value || store.get(`rv_${id}`);
      $(id).innerHTML = `<option value="all">全部合约</option>${opts}`;
      if ([...$(id).options].some((o) => o.value === cur)) $(id).value = cur;
    }
    buildBoard();
    renderList();
    render(true);
    renderLog(S.t, true);
  }

  async function seek(t) {
    const m = S.meta;
    S.t = Math.max(m.start, Math.min(m.end, t));
    S.frames = {}; S.trades = {};
    S.loadedFrom = S.loadedTo = S.t - PRE_MS;
    for (const col of Object.values(S.cols)) { col.anchor = null; col.userAt = 0; col.sig = ''; }
    await fetchMore(true);
    render(true);
  }

  async function fetchMore(reset = false) {
    if (S.fetching && !reset) return;
    S.fetching = true;
    const seq = ++S.seq;
    const t0 = S.loadedTo, t1 = Math.min(S.meta.end, t0 + Math.max(CHUNK_MS, S.speed * 4000));   // 高倍速一次多取一些
    try {
      const d = await getJSON(`/api/frames?tag=${S.meta.tag}&prefix=${S.meta.prefix}&t0=${t0}&t1=${t1}`);
      if (seq !== S.seq) return;
      for (const [kind, src] of [['frames', d.frames], ['trades', d.trades]]) {
        for (const [s, rows] of Object.entries(src)) {
          const arr = S[kind][s] || (S[kind][s] = []);
          const lastTs = arr.length ? arr[arr.length - 1][0] : -Infinity;
          for (const r of rows) if (r[0] > lastTs) arr.push(r);
        }
      }
      S.loadedTo = t1;
    } finally { if (seq === S.seq) S.fetching = false; }
  }

  // ---------- 挑单列表 ----------
  function renderList() {
    const code = $('wcode').value, fate = $('fate').value, birth = $('birth').value;
    const shown = new Set(S.shown.map((c) => c.symbol));
    S.list = S.meta.walls.filter((w) => shown.has(w.symbol) && (code === 'all' || w.symbol === code)
      && (fate === 'all' || (fate === 'ok' ? w.fate === '到收盘仍在' : fate === 'far' ? w.went_far
        : fate === 'contest' ? w.contested : fate === 'sup' ? w.supported : fate === 'held' ? w.held : w.fate === fate))
      && (birth === 'all' || w.birth === birth));
    $('count').textContent = `${S.list.length} 张`;
    S.pickIdx = S.sel ? S.list.indexOf(S.sel) : null;      // 列表变了，编号跟着变
    $('list').tBodies[0].innerHTML = S.list.map((w, i) => `<tr data-i="${i}" class="${S.sel === w ? 'cur' : ''}">
      <td class="no">${i + 1}</td><td>${hms(w.first_ms)}</td><td>${w.code}</td><td class="${w.side === 'bid' ? 'buy' : 'sell'}">${w.side === 'bid' ? '买' : '卖'}</td>
      <td>${fmtP(w.price, tickOf(w.symbol))}</td><td>${w.peak}/${w.thr}</td>
      <td class="${w.alerted ? 'al' : ''}">${w.birth}${w.alerted && w.birth !== '提醒' ? '→提醒' : ''}</td><td>${w.fate}${[w.moves ? `移位${w.moves > 1 ? `×${w.moves}` : ''}` : '', w.supported ? '支撑' : '', w.contested ? `争夺${w.contests > 1 ? `×${w.contests}` : ''}` : '', w.went_far ? '走远过' : ''].filter(Boolean).map((x) => `·${x}`).join('')}</td><td>${w.life}s</td></tr>`).join('');
    for (const tr of $('list').tBodies[0].rows) tr.onclick = () => pick(S.list[+tr.dataset.i]);
  }

  // 选中一张单：列表高亮、详情、订单流里的选中框；不改变播放时刻
  function select(w) {
    S.sel = w;
    for (const tr of $('list').tBodies[0].rows) {
      const on = S.list[+tr.dataset.i] === w;
      tr.classList.toggle('cur', on);
      if (on) tr.scrollIntoView({ block: 'nearest' });
    }
    if (!w) { $('detail').textContent = '这一刻之前没有列表里的单。'; return; }
    const tick = tickOf(w.symbol);
    const sideName = w.side === 'bid' ? '买' : '卖';
    $('detail').innerHTML = `<b>${w.code} ${sideName} ${fmtP(w.price, tick)}</b>　出现 ${hms(w.first_ms)}<br>
      出生判定 <b>${w.birth}</b>${w.rejudge.length ? `（之后：${w.rejudge.join('、')}）` : ''}，${w.alerted ? `<b style="color:var(--alert)">弹出 ${hms(w.alert_ms)}</b>` : '没弹出'}<br>
      首量 ${w.size0} 手，峰值 ${w.peak}，门槛 ${w.thr}；出现时在${sideName}${w.level_no ?? '-'}档<br>
      本侧 5 档 ${w.own_total}，对面 5 档 ${w.opp_total}，对面最大 ${w.opp_max}<br>
      ${w.moves ? `移位 ${w.moves} 次：${w.segments.map(([, p]) => fmtP(p, tick)).join(' → ')}<br>` : ''}支撑 ${w.supports} 次${w.supports ? `（${Object.entries(w.support_gaps).map(([g, n]) => `离它${g}格 ${n}次`).join('、')}）` : ''}；期间这一价被吃 ${w.eaten_lots} 手、补 ${w.totals.wall_add || 0} 手，撤 ${w.cancel_lots} 手${w.cancel_lots && w.final !== 'pulled' ? '（没成交的减少，没到一半不算撤单）' : ''}${w.merged ? `；实盘中途重建了 ${w.merged} 次，已并为同一张` : ''}<br>
      ${w.contested ? `争夺中防守区补 ${w.totals.zone_add || 0} 手、撤 ${w.totals.zone_cancel || 0} 手；` : ''}争夺中反攻 ${w.totals.up || 0} 手${w.contested ? `；墙价被吃后争夺 ${w.contests} 次` : ''}<br>
      ${w.ledger ? `账（只算大单这一价）：起 ${w.ledger.start} + 补 ${w.ledger.add} − 成交 ${w.ledger.eat} − 撤 ${w.ledger.cancel} = 剩 ${w.ledger.remain}<br>` : ''}
      存活 ${w.life} 秒，结局 <b>${w.fate}</b>${w.move_ticks != null ? `（${w.move_ticks > 0 ? '+' : ''}${w.move_ticks}格）` : ''}${w.went_far ? '（价格走远过）' : ''}${w.disp != null ? `；位移 ${w.disp > 0 ? '+' : ''}${w.disp}格` : ''}
      <div>最佳进场（${w.side === 'bid' ? '卖一' : '买一'}最近）：<b id="entryNow" class="entry-text">-</b></div>
      <div>最远出场（${w.side === 'bid' ? '买一' : '卖一'}最远）：<b id="exitNow" class="exit-text">-</b></div>
      <div class="tl">${w.timeline.filter(([, k]) => !CHIP_SKIP.test(k)).map(([ts, k]) => `<a data-ts="${ts}">${hms(ts)} ${k}</a>`).join('')}</div>`;
    for (const a of $('detail').querySelectorAll('a[data-ts]')) a.onclick = () => seek(+a.dataset.ts - PRE_MS);
    renderLog(S.t, true);
  }

  // 点一张：选中并从它出现前 3 秒开始播
  async function pick(w) {
    select(w);
    S.pickIdx = S.list.indexOf(w);          // 从这一张开始，播放中后面出现的单的进出场格一起标（带编号）
    await seek(w.first_ms - PRE_MS);
    renderLog(S.t, true);
    S.playing = true; paintPlay();
  }

  // ---------- 合约列 ----------
  function buildBoard() {
    const board = $('board');
    board.innerHTML = '';
    S.cols = {};
    for (const c of S.shown) {
      const el = document.createElement('div');
      el.className = 'col';
      el.innerHTML = `<div class="ch"><b title="${c.code}">${shortCode(c.code)}</b><span class="thr"></span></div>
        <div class="ch2"><span class="lp"></span><span class="note"></span></div>
        <div class="sc"><table><thead><tr><th>买挂单</th><th>价格</th><th>卖挂单</th><th>当前</th><th>5分钟</th></tr></thead><tbody></tbody></table></div>`;
      board.appendChild(el);
      const col = {
        el, tick: c.tick, sc: el.querySelector('.sc'), tbody: el.querySelector('tbody'), lp: el.querySelector('.lp'),
        thr: el.querySelector('.thr'), note: el.querySelector('.note'), anchor: null, userAt: 0, sig: '', needScroll: true,
      };
      // 手动滚动（滚轮、触摸、拖动）暂停跟随，停手 3 秒后回到最新价
      const touched = () => { col.userAt = Date.now(); };
      for (const type of ['wheel', 'touchmove', 'pointerdown']) col.sc.addEventListener(type, touched, { passive: true });
      S.cols[c.symbol] = col;
    }
  }

  const thrAt = (s, t) => {
    const line = S.meta.thr[s];
    if (!line || !line.length) return null;
    return line[Math.max(bisectRight(line, t) - 1, 0)][1];
  };

  // 选中这张单在 t 时刻的最佳进场价：对手价一离它最近的一次（出现到结束之间；结束后不标）
  // 进出差：最佳进场价到最远出场价能走多少格（买单 = 买一最高 − 卖一最低，卖单反过来）
  const spanOf = (w, ent, ex) => (ent && ex ? Math.round(((ex.price - ent.price) / tickOf(w.symbol)) * (w.side === 'bid' ? 1 : -1)) : null);
  // 这一列要标的进出场格：从点选的那张到当前跟随到的那张之间、这个合约上还没结束的单，各标各的，格子左上角写编号；
  // 刚结束的单闪几下再消失（闪的时长按倍速换算成约 1.5 秒）
  function entryMarks(s, t, steps) {
    const out = new Map();
    const i1 = S.list.indexOf(S.sel);
    if (i1 < 0) return out;
    const i0 = S.pickIdx != null && S.pickIdx >= 0 && S.pickIdx <= i1 ? S.pickIdx : i1;
    const win = ENDFLASH_MS * (S.playing ? S.speed : 1);
    const add = (key, kind, n, w, at, flash) => {
      const o = out.get(key) || { entry: [], exit: [], flash: false, tips: [] };
      o[kind].push(n);
      o.flash = o.flash || flash;
      o.tips.push(`#${n} ${kind === 'entry' ? `最佳进场（${w.side === 'bid' ? '卖一' : '买一'}最近）` : `最远出场（${w.side === 'bid' ? '买一' : '卖一'}最远）`} ${hms(at)}${flash ? ' · 这张单已结束' : ''}`);
      out.set(key, o);
    };
    for (let i = i0; i <= i1; i++) {
      const w = S.list[i];
      if (w.symbol !== s || t < w.first_ms || t > w.end_ms + win) continue;
      const ended = t > w.end_ms;
      const at = ended ? w.end_ms : t;
      const ent = entryAt(w, at), ex = entryAt(w, at, 'exit');
      if (ent) add(steps(ent.price), 'entry', i + 1, w, ent.ts, ended);
      if (ex && spanOf(w, ent, ex) > 0) add(steps(ex.price), 'exit', i + 1, w, ex.ts, ended);   // 出场不比进场好就不标
    }
    return out;
  }

  // field = entry（对手价一最近 = 最佳进场）或 exit（同向价一最远 = 最远出场）
  function entryAt(w, t, field = 'entry') {
    const line = w && w[field];
    if (!line || !line.length || t < w.first_ms || t > w.end_ms) return null;
    const i = bisectRight(line, t) - 1;
    return i >= 0 ? { ts: line[i][0], price: line[i][1] } : null;
  }

  // 这一刻在跟踪的大单（出现到结束之间）：弹出过 = mark，没弹出 = mk2；时间线上最近一次是“移出5档” = lost
  function marksAt(s, t, tick) {
    const out = new Map();
    for (const w of S.wallsBy[s] || []) {
      if (w.first_ms > t || w.end_ms < t) continue;
      let lost = false;
      for (const [ts, k] of w.timeline) {
        if (ts > t) break;
        if (k.startsWith('移（')) lost = true; else if (k.startsWith('在') || k === '出现') lost = false;
      }
      const alerted = w.alerted && w.alert_ms <= t;
      const key = Math.round(priceAt(w, t) / tick);
      const prev = out.get(key);
      if (!prev || alerted) out.set(key, { w, alerted, lost });
    }
    return out;
  }

  function renderCol(s, t) {
    const col = S.cols[s], tick = col.tick;
    const arr = S.frames[s] || [];
    const fi = bisectRight(arr, t) - 1;
    const f = fi >= 0 ? arr[fi] : null;
    const thr = thrAt(s, t);
    col.thr.textContent = thr != null ? `挂${thr}` : '';
    if (!f) {
      if (col.sig !== 'empty') { col.tbody.innerHTML = ''; col.lp.textContent = ''; col.note.textContent = '暂无盘口'; col.sig = 'empty'; }
      return;
    }
    const [, bids, asks, last, backfill] = f;
    const steps = (p) => Math.round(p / tick);
    // 跟随最新价：没在手动滚动时锚点 = 最新价；手动滚动过、停手满 3 秒后重新居中
    const idle = Date.now() - col.userAt > FOLLOW_IDLE_MS;
    col.el.classList.toggle('paused', !idle);
    const ref = last ?? (bids[0] && asks[0] ? (bids[0][0] + asks[0][0]) / 2 : ((bids[0] || asks[0]) || [null])[0]);
    if (idle && ref != null && (col.anchor == null || steps(ref) !== col.anchor || col.userAt)) {
      const to = steps(ref);
      if (col.anchor != null && col.anchor !== to && !col.userAt) {
        // 残影：记住价格从哪移过来，按上移 / 下移画渐隐轨迹；低倍速、小幅移动时阶梯平滑滑过去
        // 残影时长随倍速缩短：1× 0.9 秒，10× 0.09 秒，最短 0.08 秒
        const dur = Math.max(GHOST_MIN_MS, GHOST_MS / (S.playing ? S.speed : 1));
        col.ghost = { from: col.anchor, to, at: performance.now(), dur };
        if (S.playing ? S.speed <= SLIDE_MAX_SPEED : true) col.slideFrom = Math.abs(to - col.anchor) <= SLIDE_MAX_STEPS ? col.anchor : null;
      }
      col.anchor = to; col.needScroll = true; col.userAt = 0;
    }
    if (col.anchor == null) return;
    const trades = S.trades[s] || [];
    const tEnd = bisectRight(trades, t);
    // 价格格徽标（近 4 秒）：实盘的判定 / 弹出 + 回放口径的支撑 / 抗 / 撤 / 吃 / 出 / 回；同一格可同时有几个（如 平 + 抗）
    // 徽标位置见 addTag：空单事件在左、多单事件在右
    const tags = new Map();
    // 按事件方向放：空单（卖挂单）的事件放左边的买挂单格，多单（买挂单）的事件放右边的卖挂单格
    const addTag = (key, cls, short, side) => {
      const o = tags.get(key) || { bid: [], ask: [] };
      const list = o[side === 'ask' ? 'ask' : 'bid'];
      if (!list.some((x) => x[1] === short)) list.push([cls, short]);
      tags.set(key, o);
    };
    let alerted = false;
    // 过程类（补 / 被打 / 支撑 / 抗 / 反攻）只在发生的那一帧显示，下一帧没再发生就消失；
    // 弹一直显示到这张单结束；判定、状态、结束类保留 TAG_MS
    const evs = S.meta.events[s] || [];
    const frameTs = f[0];
    for (let k = bisectRight(evs, t - TAG_MS, (e) => e.ts); k < evs.length && evs[k].ts <= t; k++) {
      const e = evs[k];
      const group = e.cat.split('·')[0];
      // 弹、移、争是持续的状态，按每张单当前的状态画（见下面）；这里只画一次性的
      if (e.price == null || PERSIST_CATS.has(e.cat)) continue;
      if (FRAME_CATS.has(e.cat) && e.ts !== frameTs) continue;
      // 三种颜色：出生 = birth；状态（移 / 争 / 破 / 撤 / 弹 / 大成交）= state；状态里面的事（撑 / 打 / 补 / 吃 / 攻）= inner
      const cls = group === '出生' ? 'birth' : INNER_CATS.has(e.cat) ? 'inner' : 'state';
      addTag(steps(e.price), cls, e.short, e.side);
      if (group === '弹') alerted = true;
    }
    for (const w of S.wallsBy[s] || []) {
      if (t < w.first_ms || t > w.end_ms) continue;
      const st = stateAt(w, t);                  // 在（不显示）/ 移 / 争
      const wp = steps(priceAt(w, t));
      if (st === '移') addTag(wp, 'state', '移', w.side);
      if (st === '争') addTag(wp, 'state', '争', w.side);
      if (w.alerted && w.alert_ms <= t) {
        addTag(wp, 'state', '弹', w.side);
        if (t - w.alert_ms < TAG_MS) alerted = true;
      }
    }
    const marks = marksAt(s, t, tick);
    const sel = S.sel && S.sel.symbol === s ? S.sel : null;
    col.el.classList.toggle('alerted', alerted);
    col.el.classList.toggle('cur', !!sel);
    const sig = `${fi}|${col.anchor}|${tEnd}|${[...tags].map(([k, o]) => `${k}${o.bid}/${o.ask}`).join()}|${[...marks].map(([k, m]) => `${k}${m.alerted ? 'a' : ''}${m.lost ? 'l' : ''}`).join()}|${sel ? sel.wall_id : ''}|${[...entryMarks(s, t, steps)].map(([k, o]) => `${k}${o.entry}/${o.exit}${o.flash ? 'f' : ''}`).join()}|${Math.floor(t / 1000)}|${col.ghost && performance.now() - col.ghost.at < col.ghost.dur ? 'g' : ''}`;
    if (sig === col.sig && !col.needScroll) return;
    col.sig = sig;
    col.lp.textContent = last != null ? fmtP(last, tick) : '';

    const bidMap = new Map(bids.map(([p, n]) => [steps(p), n]));
    const askMap = new Map(asks.map(([p, n]) => [steps(p), n]));
    const bestBid = bids.length ? steps(bids[0][0]) : null, bestAsk = asks.length ? steps(asks[0][0]) : null;
    // 5 分钟成交：每个价位总量 + 大成交分段；当前 = 最新一笔成交（显示在它成交的价位）
    const vol = new Map();
    for (let k = bisectRight(trades, t - VOL_MS); k < tEnd; k++) {
      const [, p, n, side, big] = trades[k];
      const key = steps(p);
      const v = vol.get(key) || { total: 0, bigs: [], small: 0 };
      v.total += n;
      if (big) v.bigs.push([n, side]); else v.small += n;
      vol.set(key, v);
    }
    let maxVol = 1;
    for (const v of vol.values()) maxVol = Math.max(maxVol, v.total);
    const lt = tEnd > 0 ? trades[tEnd - 1] : null;
    const ltKey = lt ? steps(lt[1]) : null;
    const ltCls = lt ? ` ${lt[3] === 'sell' ? 'sell' : lt[3] === 'buy' ? 'buy' : ''}${t - lt[0] > NOW_STALE_MS ? ' stale' : ''}` : '';

    // 价位：锚点上下连续列出，至少 HALF 格；盘口稀疏（远档离得远）时自动加长到能放下所有挂单 / 标记，
    // 只有远到 MAX_HALF 格以外才改成只列有内容的价位（避免整列突然缩成几行）
    const bookSteps = [...bids, ...asks].map(([p]) => steps(p));
    const far = Math.max(0, ...bookSteps.map((k) => Math.abs(k - col.anchor)), ...[...marks.keys()].map((k) => Math.abs(k - col.anchor)));
    const half = Math.max(HALF, far + 5);
    const sparse = half > MAX_HALF;
    const selKey = sel && t >= sel.first_ms - PRE_MS ? steps(priceAt(sel, t)) : null;
    const ee = entryMarks(s, t, steps);
    let ladder;
    if (sparse) {
      const set = new Set([...bookSteps, col.anchor, ...vol.keys(), ...marks.keys()]);
      if (selKey != null) set.add(selKey);
      ladder = [...set].sort((a, b) => b - a);
    } else {
      ladder = [];
      for (let k = half; k >= -half; k--) ladder.push(col.anchor + k);
    }
    ladder = ladder.filter((k) => k * tick > 0);   // 期权价格不会 ≤ 0
    let note = backfill ? '补记帧' : '';
    if (selKey != null && !sparse) {
      if (selKey > col.anchor + half) note = `选中在上方${selKey - col.anchor - half}格外`;
      else if (selKey < col.anchor - half) note = `选中在下方${col.anchor - half - selKey}格外`;
    }
    col.note.textContent = note;
    const lastKey = last != null ? steps(last) : null;
    const age = col.ghost ? performance.now() - col.ghost.at : Infinity;
    const g = col.ghost && age < col.ghost.dur ? col.ghost : null;
    const gLo = g ? Math.min(g.from, g.to) : 0, gHi = g ? Math.max(g.from, g.to) : 0;

    const html = [];
    for (const k of ladder) {
      const b = bidMap.get(k), a = askMap.get(k);
      const spread = bestBid != null && bestAsk != null && k > bestBid && k < bestAsk;
      const m = marks.get(k);
      const tag = tags.get(k);
      const badge = (list) => (list && list.length ? `<span class="tags">${list.map(([c, x]) => `<span class="tag ${c}">${x}</span>`).join('')}</span>` : '');
      const e = ee.get(k);
      const pcls = `p${m ? (m.lost ? ' lost' : m.alerted ? ' mark' : ' mk2') : ''}${e && e.entry.length ? ' entry' : ''}${e && e.exit.length ? ' exit' : ''}${e && e.flash ? ' eflash' : ''}`;
      const num = e ? `<span class="num${e.entry.length && e.exit.length ? ' both' : e.exit.length ? ' x' : ''}">${[...e.entry, ...e.exit].join(',')}</span>` : '';
      const ptitle = e ? ` title="${e.tips.join('&#10;')}"` : m ? ` title="${m.w.side === 'bid' ? '买' : '卖'}挂单 · 出生判定 ${m.w.birth}${m.alerted ? ' · 已弹出' : ' · 没弹出'}${m.lost ? ' · 已移出5档，这是最后看到的位置' : ''}"` : '';
      const v = vol.get(k);
      let vCell = '>';
      if (v) {
        const bigs = [...v.bigs].sort((x, y) => y[0] - x[0]);
        const segs = bigs.map(([n, side]) => `<b class="seg big ${side === 'sell' ? 'sell' : 'buy'}" style="flex:${n}"></b>`).join('')
          + (v.small ? `<b class="seg small" style="flex:${v.small}"></b>` : '');
        vCell = ` title="5分钟共 ${v.total}手${bigs.length ? ` · 大成交 ${bigs.map(([n, sd]) => `${sd === 'sell' ? '卖' : '买'}${n}`).join('、')}` : ''}">`
          + `<span class="vbar" style="--w:${Math.round((v.total / maxVol) * 100)}%">${segs}</span><span class="vtot">${v.total}</span>`;
      }
      const trail = g && k >= gLo && k <= gHi && k !== lastKey;
      const rcls = [k === lastKey ? 'cur' : '', spread ? 'spread' : '', k === selKey ? 'focus' : '', trail ? `ghost ${g.to > g.from ? 'up' : 'down'}` : ''].join(' ').trim();
      const gstyle = trail && !m ? ` style="animation-duration:${Math.round(g.dur)}ms;animation-delay:-${Math.round(age)}ms"` : '';
      html.push(`<tr class="${rcls}"><td class="bid${b != null ? ' n' : ''}${b != null && thr != null && b >= thr ? ' wall' : ''}">${b ?? ''}${badge(tag && tag.ask)}</td>`
        + `<td class="${pcls}"${ptitle}${gstyle}>${num}${fmtP(k * tick, tick)}</td>`
        + `<td class="ask${a != null ? ' n' : ''}${a != null && thr != null && a >= thr ? ' wall' : ''}">${a ?? ''}${badge(tag && tag.bid)}</td>`
        + `<td class="now${k === ltKey ? ltCls : ''}">${k === ltKey ? `<span class="top">${lt[2]}</span>` : ''}</td><td class="v"${vCell}</td></tr>`);
    }
    col.tbody.innerHTML = html.join('');
    if (col.needScroll) {
      col.needScroll = false;
      const idx = Math.max(0, ladder.indexOf(col.anchor));
      const head = col.sc.querySelector('thead').offsetHeight;
      const target = head + idx * ROW_H - col.sc.clientHeight / 2 + ROW_H / 2;
      const from = col.slideFrom;
      col.slideFrom = null;
      if (from != null && !sparse) {
        // 先停在旧价位，再平滑滑到新价位：滑动方向就是价格方向
        col.sc.scrollTop = target - (from - col.anchor) * ROW_H;
        col.sc.scrollTo({ top: target, behavior: 'smooth' });
      } else col.sc.scrollTop = target;
    }
  }

  // ---------- 事件 ----------
  function eventMatch(e) {
    const code = $('ecode').value, cat = $('ecat').value;
    if (!S.cols[e.s]) return false;
    if (code !== 'all' && e.s !== code) return false;
    return cat === 'all' || e.cat === cat || e.cat.startsWith(`${cat}·`);
  }
  function renderLog(t, force = false) {
    if (!S.meta) return;
    const i = bisectRight(S.flat, t, (e) => e.ts);
    const key = `${i}|${$('ecode').value}|${$('ecat').value}|${S.sel ? S.sel.symbol + S.sel.wall_id : ''}|${S.shown.length}`;
    if (!force && key === S.logKey) return;
    S.logKey = key;
    const out = [];
    const sel = S.sel;
    for (let k = i - 1; k >= 0 && out.length < 80; k--) {
      const e = S.flat[k];
      if (!eventMatch(e)) continue;
      const me = sel && e.s === sel.symbol && e.side === sel.side && e.price === sel.price && e.ts >= sel.first_ms - 1000 && e.ts <= sel.end_ms + 1000;
      const group = e.cat.split('·')[0];
      out.push(`<div class="${me ? 'me' : ''}" data-ts="${e.ts}"><span class="t">${bj(e.ts).slice(0, 10)}</span> <span class="c">${e.s.split('.')[1]}</span>`
        + `<span class="k ${group}">${e.cat.replace('·', ' ')}</span>${e.text}</div>`);
    }
    $('log').innerHTML = out.join('') || '<div>这一刻之前没有符合条件的事件</div>';
    for (const d of $('log').querySelectorAll('div[data-ts]')) d.onclick = () => { S.playing = false; paintPlay(); seek(+d.dataset.ts - 500); };
  }

  // 播放到列表里下一张单出现的时刻，底部自动切到那一张（只往后切，不影响播放）
  function follow(t) {
    const i = S.list.indexOf(S.sel);
    const j = bisectRight(S.list, t, (w) => w.first_ms) - 1;
    if (j > i) select(S.list[j]);
  }

  function paintEntry(t) {
    const el = $('entryNow');
    if (!el || !S.sel) return;
    const ent = entryAt(S.sel, t), tick = tickOf(S.sel.symbol);
    const gap = (p) => Math.round(Math.abs(p - S.sel.price) / tick);
    const idle = t > S.sel.end_ms ? '这张单已结束' : '还没出现';
    el.textContent = ent ? `${fmtP(ent.price, tick)}，离挂单 ${gap(ent.price)} 格（${hms(ent.ts)}）` : idle;
    const ex = entryAt(S.sel, t, 'exit');
    // 进出差：从最佳进场价到最远出场价能走多少格（买单 = 买一最高 − 卖一最低，卖单反过来）
    const span = spanOf(S.sel, ent, ex);
    $('exitNow').textContent = span != null && span <= 0 ? '还没有比进场价更好的出场位置' : ex ? `${fmtP(ex.price, tick)}，离挂单 ${gap(ex.price)} 格（${hms(ex.ts)}）${span != null ? `，比进场价 ${span >= 0 ? '多' : '少'} ${Math.abs(span)} 格` : ''}` : idle;
  }

  function render(force = false) {
    if (!S.meta) return;
    follow(S.t);
    const now = performance.now();
    if (!force && now - S.renderedAt < 90) return;
    S.renderedAt = now;
    for (const s of Object.keys(S.cols)) renderCol(s, S.t);
    renderLog(S.t);
    paintEntry(S.t);
    $('clock').textContent = bj(S.t);
    $('slider').value = Math.round(((S.t - S.meta.start) / Math.max(1, S.meta.end - S.meta.start)) * 1000);
  }

  // ---------- 播放 ----------
  function loop(now) {
    const dt = S.last ? now - S.last : 0;
    S.last = now;
    if (S.meta) {
      if (S.playing) {
        const next = S.t + dt * S.speed;
        if (next > S.loadedTo) { S.t = S.loadedTo; $('status').textContent = '缓冲…'; } else { S.t = next; $('status').textContent = ''; }
        if (S.t >= S.meta.end) { S.playing = false; paintPlay(); }
        if (S.loadedTo - S.t < Math.max(20000, S.speed * 3000) && S.loadedTo < S.meta.end) fetchMore();
      }
      render();                                  // 暂停时也刷新：滚动停手后回到最新价
    }
    requestAnimationFrame(loop);
  }
  const paintPlay = () => { $('play').textContent = S.playing ? '暂停' : '播放'; };
  const step = (ms) => { S.playing = false; paintPlay(); S.t += ms; if (S.t > S.loadedTo - 1000) fetchMore(); render(true); };
  $('play').onclick = () => { S.playing = !S.playing; paintPlay(); };
  $('back').onclick = () => (S.t - 500 < S.loadedFrom ? seek(S.t - 500) : step(-500));
  $('fwd').onclick = () => step(500);
  function setSpeed(v) {
    S.speed = SPEEDS.includes(v) ? v : 1;
    for (const x of document.querySelectorAll('.speeds button')) x.classList.toggle('on', +x.dataset.speed === S.speed);
    store.set('rv_speed', S.speed);
  }
  for (const b of document.querySelectorAll('.speeds button')) b.onclick = () => setSpeed(+b.dataset.speed);
  $('slider').onchange = async () => {
    const t = S.meta.start + (+$('slider').value / 1000) * (S.meta.end - S.meta.start);
    select(S.list[bisectRight(S.list, t, (w) => w.first_ms) - 1] || null);
    await seek(t);
  };
  document.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'SELECT' || e.target.tagName === 'INPUT') return;
    if (e.code === 'Space') { e.preventDefault(); $('play').click(); }
    else if (e.code === 'Escape') {                   // 所有列结束手动滚动，一起回到最新价
      e.preventDefault();
      for (const col of Object.values(S.cols)) { col.userAt = 0; col.needScroll = true; col.sig = ''; }
      render(true);
    }
    else if (e.code === 'ArrowLeft') { e.preventDefault(); $('back').click(); }
    else if (e.code === 'ArrowRight') { e.preventDefault(); $('fwd').click(); }
    else if (e.code === 'ArrowUp' || e.code === 'ArrowDown') {     // ↑ 加快、↓ 减慢
      e.preventDefault();
      const i = SPEEDS.indexOf(S.speed) + (e.code === 'ArrowUp' ? 1 : -1);
      setSpeed(SPEEDS[Math.max(0, Math.min(SPEEDS.length - 1, i))]);
    }
  });
  // 每秒记一次当前位置（时段、品种、选中的单、播放时刻）
  setInterval(() => {
    if (!S.meta) return;
    const w = S.sel;
    store.set('rv_pos', JSON.stringify({ tag: S.meta.tag, prefix: S.meta.prefix, t: Math.round(S.t),
      wall: w ? { symbol: w.symbol, side: w.side, price: w.price, first_ms: w.first_ms } : null, pick: S.pickIdx }));
  }, 1000);
  window.addEventListener('resize', () => { for (const col of Object.values(S.cols)) col.needScroll = true; });
  requestAnimationFrame(loop);
  init().catch((err) => { $('status').textContent = `载入失败：${err.message}`; });
})();
