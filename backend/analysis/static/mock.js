// 原型用的模拟数据源。之后接入真实数据时，用同样接口的 LiveSource 替换。
// 两类提醒：wall（大手数挂单，按“档位挂单量中位数”的倍数）和 trade（大成交，按“常见大单量”的倍数）。
(function () {
  const CATALOG = [
    { code: 'bu', name: '沥青', exchange: 'SHFE', tick: 1, base: 5387, med: 10, ref: 20, main: '2611',
      months: ['2611', '2612', '2701', '2702', '2703', '2704', '2705', '2706', '2707', '2708', '2709', '2710'], options: [] },
    { code: 'au', name: '沪金', exchange: 'SHFE', tick: 0.02, base: 867.22, med: 3, ref: 10, main: '2612',
      months: ['2612', '2702', '2704', '2706', '2708', '2710'],
      options: [880, 900, 920, 940].map((k, i) => ({ id: `2612C${k}`, kind: 'call', base: 18 - i * 4, tick: 0.02 }))
        .concat([860, 840, 820, 800].map((k, i) => ({ id: `2612P${k}`, kind: 'put', base: 9 - i * 2, tick: 0.02 }))) },
    { code: 'ag', name: '沪银', exchange: 'SHFE', tick: 1, base: 9876, med: 12, ref: 25, main: '2612',
      months: ['2612', '2701', '2702', '2703', '2704', '2705', '2706'],
      options: [10000, 10200, 10400, 10600].map((k, i) => ({ id: `2612C${k}`, kind: 'call', base: 260 - i * 50, tick: 1 }))
        .concat([9800, 9600, 9400, 9200].map((k, i) => ({ id: `2612P${k}`, kind: 'put', base: 200 - i * 40, tick: 1 }))) },
    { code: 'fu', name: '燃油', exchange: 'SHFE', tick: 1, base: 4589, med: 4, ref: 7, main: '2705',
      months: ['2701', '2703', '2705', '2707', '2709'], options: [] },
    { code: 'rb', name: '螺纹钢', exchange: 'SHFE', tick: 1, base: 3120, med: 40, ref: 60, main: '2601',
      months: ['2601', '2605', '2610'], options: [] },
    { code: 'i', name: '铁矿石', exchange: 'DCE', tick: 0.5, base: 785.5, med: 30, ref: 45, main: '2601',
      months: ['2601', '2605', '2609'], options: [] },
  ];
  const params = {
    window_sec: 300,
    trade_list_ratio: 5, trade_notify_ratio: 8, huge_ratio: 12, trade_min_lots: 10,
    wall_ratio: 8, wall_min_lots: 50, wall_list_hold_sec: 5, wall_notify_hold_sec: 30, wall_instant_ratio: 20,
    wall_symmetric_ratio: 0.5, wall_max_spread_ticks: 10,
    auto_close_min: 0, auto_close_trade_min: 0, auto_close_wall_min: 0,
  };
  const rnd = (a, b) => a + Math.random() * (b - a);
  const pick = (list) => list[Math.floor(Math.random() * list.length)];
  const snap = (value, tick) => +(Math.round(value / tick) * tick).toFixed(4);
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const stamp = (ts) => { const d = new Date(ts); return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`; };

  const enabled = new Set(['bu', 'au', 'ag']);
  CATALOG.find((p) => p.code === 'fu').pinnedInList = true;  // 演示“已添加但关闭”的品种
  const markets = {};
  const alerts = [];
  const walls = new Map();   // wall id -> wall
  let nextId = 1, nextWall = 1;

  function instrumentId(product, month) {
    return product.exchange === 'CZCE' ? `${product.code}${month.slice(1)}` : `${product.code}${month}`;
  }

  function buildContracts(product) {
    const list = product.months.map((month, index) => ({
      symbol: `${product.exchange}.${instrumentId(product, month)}`, kind: 'future', main: month === product.main,
      tick: product.tick, base: snap(product.base * (1 + index * 0.004), product.tick),
      med: Math.max(1, Math.round(product.med * (month === product.main ? 1 : rnd(0.15, 0.5)))),
      ref: Math.max(2, Math.round(product.ref * (month === product.main ? 1 : rnd(0.15, 0.5)))),
    }));
    for (const option of product.options) {
      list.push({ symbol: `${product.exchange}.${product.code}${option.id}`, kind: option.kind, main: false,
        tick: option.tick, base: option.base, med: 6, ref: 8 });
    }
    return list;
  }

  for (const product of CATALOG) {
    product.contracts = buildContracts(product);
    for (const c of product.contracts) {
      const m = markets[c.symbol] = { ...c, product: product.code, name: `${product.name}${c.symbol.split('.')[1].replace(product.code, '')}`,
        last: c.base, volume: new Map(), samples: Math.floor(rnd(140, 600)), lastTs: Date.now(),
        dayVolume: Math.round(c.ref * rnd(800, 3000)) };
      for (let k = -12; k <= 12; k++) {
        const p = snap(c.base + k * c.tick, c.tick);
        const base = Math.max(0, c.ref * rnd(0.5, 6) * Math.exp(-Math.abs(k) / 5));
        const buy = Math.round(base * rnd(0.3, 0.7)), sell = Math.round(base * rnd(0.3, 0.7));
        m.volume.set(p, { buy, sell, unknown: 0, bigs: [] });
      }
    }
  }

  function addVolume(m, price, side, size, big = false) {
    const cell = m.volume.get(price) || { buy: 0, sell: 0, unknown: 0, bigs: [] };
    cell[side] += size;
    if (big) cell.bigs.push([size, side]);
    m.volume.set(price, cell);
  }

  // ---------- 大成交 ----------
  const POSITION = { buy: ['疑似多开', '疑似空平', '换手'], sell: ['疑似空开', '疑似多平', '换手'] };
  function tradeAlert(symbol, opts = {}) {
    const m = markets[symbol];
    const ratio = opts.ratio ?? +(params.trade_list_ratio + Math.pow(Math.random(), 2.2) * 18).toFixed(2);
    const size = Math.max(params.trade_min_lots, Math.round(ratio * m.ref));
    const side = opts.side ?? (Math.random() < 0.5 ? 'buy' : 'sell');
    // 同一价位既可能有主动买也可能有主动卖的大成交
    const price = snap(m.last + (Math.random() < 0.5 ? m.tick : 0), m.tick);
    const ts = opts.ts ?? Date.now();
    const level = ratio >= params.huge_ratio ? 3 : ratio >= params.trade_notify_ratio ? 2 : 1;
    const position = pick(POSITION[side]);
    const dOi = position === '换手' ? 0 : Math.round(size * rnd(0.3, 0.9)) * (/开/.test(position) ? 1 : -1);
    const tags = opts.tags ?? [];
    addVolume(m, price, side, size, true);
    const alert = { id: nextId++, type: 'trade', symbol, ts_ms: ts, time: stamp(ts), price, size, side,
      reference: m.ref, ratio, d_oi: dOi, position, tags, level, notify: level >= 2 && !tags.length, replay: !!opts.replay };
    alerts.push(alert);
    return alert;
  }

  // ---------- 大挂单 ----------
  // 状态：holding 挂着 / eaten 被吃 / pulled 撤走 / out 移出 5 档（看不见，不等于撤单）
  function createWall(symbol, opts = {}) {
    const m = markets[symbol];
    const side = opts.side ?? (Math.random() < 0.5 ? 'bid' : 'ask');
    const depthIndex = opts.depth ?? Math.floor(rnd(1, 5));
    const price = side === 'bid' ? snap(m.last - depthIndex * m.tick, m.tick) : snap(m.last + (depthIndex + 1) * m.tick, m.tick);
    const ratio = opts.ratio ?? rnd(params.wall_ratio, 26);
    const size = Math.max(params.wall_min_lots, Math.round(ratio * m.med));
    const wall = { id: nextWall++, symbol, side, price, size, peak: size, median: m.med,
      first_ts: Date.now() - (opts.age ?? 0) * 1000, end_ts: null, status: 'holding', listed: false, notified: false,
      replay: !!opts.replay };
    walls.set(wall.id, wall);
    checkWall(wall);
    return wall;
  }

  function wallView(wall) {
    const held = ((wall.end_ts ?? Date.now()) - wall.first_ts) / 1000;
    // 模拟：撤走时大部分是撤单、少量被成交；被吃时全部成交（实时数据由服务端按逐笔成交计算）
    const outcome = wall.status === 'pulled' ? { remain: 0, traded: Math.round(wall.size * 0.15), cancelled: wall.size - Math.round(wall.size * 0.15) }
      : wall.status === 'eaten' ? { remain: 0, traded: wall.size, cancelled: 0 } : {};
    return { ...wall, ratio: +(wall.size / wall.median).toFixed(1), held_sec: Math.round(held), ...outcome };
  }

  function checkWall(wall) {
    const view = wallView(wall);
    if (wall.status !== 'holding') return;
    if (!wall.listed && view.held_sec >= Math.min(params.wall_list_hold_sec, params.wall_notify_hold_sec)) {
      wall.listed = true;
      pushWallAlert(wall, 'appear');
    }
    const ready = view.held_sec >= params.wall_notify_hold_sec || view.ratio >= params.wall_instant_ratio;
    if (!wall.notified && ready) {
      wall.notified = true;
      pushWallAlert(wall, 'hold');
    }
  }

  function pushWallAlert(wall, stage) {
    const view = wallView(wall);
    const ts = Date.now();
    const level = stage === 'appear' ? 1 : view.ratio >= params.wall_instant_ratio ? 3 : 2;
    alerts.push({ id: nextId++, type: 'wall', stage, wall_id: wall.id, symbol: wall.symbol, ts_ms: ts,
      time: stamp(wall.replay ? wall.first_ts : ts), price: wall.price, size: wall.size, side: wall.side,
      reference: wall.median, ratio: view.ratio, level, notify: stage === 'hold' && !wall.replay, replay: wall.replay, tags: [] });
  }

  function stepWalls() {
    for (const wall of walls.values()) {
      const m = markets[wall.symbol];
      if (wall.status === 'out') {
        // 与实时后端一致：移出 5 档后，价格回到能看见时复核；被穿过算被吃
        const back = Math.abs(m.last - wall.price) / m.tick <= 4.5;
        const through = wall.side === 'bid' ? m.last <= wall.price : m.last >= wall.price;
        if (through) { wall.status = 'eaten'; wall.end_ts = Date.now(); }
        else if (back) { wall.status = 'pulled'; wall.end_ts = Date.now(); }
        continue;
      }
      if (wall.status !== 'holding') continue;
      const crossed = wall.side === 'bid' ? m.last <= wall.price : m.last >= wall.price;
      const offset = Math.abs(m.last - wall.price) / m.tick;
      if (crossed && Math.random() < 0.5) { wall.status = 'eaten'; wall.end_ts = Date.now(); continue; }
      if (offset > 5.5) { wall.status = 'out'; wall.end_ts = Date.now(); continue; }
      if (Math.random() < 0.004) { wall.status = 'pulled'; wall.end_ts = Date.now(); continue; }
      // 大挂单常常稳住：数量小幅波动但保持在阈值以上
      wall.size = Math.max(params.wall_min_lots, Math.round(wall.size * rnd(0.97, 1.03)));
      wall.peak = Math.max(wall.peak, wall.size);
      checkWall(wall);
    }
  }

  // 最新确认撤走 / 被吃的挂单标橙色；移出 5 档未确认的仍是蓝色虚线（与实时后端一致）
  function lastEnded(symbol) {
    const ended = [...walls.values()].filter((w) => w.symbol === symbol && w.listed && w.end_ts && (w.status === 'pulled' || w.status === 'eaten'))
      .sort((a, b) => b.end_ts - a.end_ts)[0];
    return ended ? [{ ...wallView(ended), lost: true, last: true }] : [];
  }

  // ---------- 行情推进 ----------
  function step() {
    for (const m of Object.values(markets)) {
      if (!enabled.has(m.product)) continue;
      if (Math.random() < 0.3) {
        const move = pick([-1, 1]);
        // 大挂单附近价格更容易“顶住”
        const blocked = [...walls.values()].some((w) => w.symbol === m.symbol && w.status === 'holding'
          && ((move > 0 && w.side === 'ask' && w.price === snap(m.last + m.tick, m.tick))
            || (move < 0 && w.side === 'bid' && w.price === snap(m.last, m.tick))));
        if (!blocked || Math.random() < 0.1) m.last = snap(m.last + move * m.tick, m.tick);
      }
      const lots = Math.round(rnd(1, m.ref));
      m.dayVolume += lots;
      m.high = Math.max(m.high ?? m.last, m.last);
      m.low = Math.min(m.low ?? m.last, m.last);
      const tradeSide = Math.random() < 0.5 ? 'buy' : 'sell';
      m.lastTrade = { price: snap(m.last, m.tick), size: lots, side: tradeSide, ts_ms: Date.now() };
      addVolume(m, snap(m.last, m.tick), tradeSide, lots);
      m.lastTs = Date.now();
      if (m.kind === 'future' && Math.random() < (m.main ? 0.004 : 0.0008)) createWall(m.symbol);
    }
    stepWalls();
  }

  function depth(m) {
    const bids = [], asks = [];
    for (let k = 0; k < 5; k++) {
      bids.push([snap(m.last - k * m.tick, m.tick), Math.max(1, Math.round(m.med * rnd(0.2, 2)))]);
      asks.push([snap(m.last + (k + 1) * m.tick, m.tick), Math.max(1, Math.round(m.med * rnd(0.2, 2)))]);
    }
    for (const w of walls.values()) {
      if (w.symbol !== m.symbol || w.status !== 'holding') continue;
      const row = (w.side === 'bid' ? bids : asks).find(([price]) => price === w.price);
      if (row) row[1] = w.size;
    }
    return { bids, asks, last_price: m.last, timestamp_ms: m.lastTs };
  }

  // 历史：40 分钟里散布一些提醒（回放，不弹出）
  const start = Date.now() - 40 * 60_000;
  for (let i = 0; i < 12; i++) {
    const symbol = pick(['SHFE.bu2611', 'SHFE.au2612', 'SHFE.ag2612', 'SHFE.bu2612']);
    tradeAlert(symbol, { replay: true, ts: start + i * 190_000 + rnd(0, 90_000), tags: i === 3 ? ['开盘'] : [] });
  }
  for (const [symbol, age] of [['SHFE.bu2611', 48], ['SHFE.bu2611', 12], ['SHFE.au2612', 75], ['SHFE.ag2612', 20]]) {
    createWall(symbol, { age, replay: true });
  }

  setInterval(step, 500);

  const productOf = (code) => CATALOG.find((p) => p.code === code);
  window.MockSource = {
    params,
    catalog() {
      return CATALOG.map((p) => ({ code: p.code, name: p.name, exchange: p.exchange }));
    },
    products() {
      return CATALOG.filter((p) => enabled.has(p.code) || p.pinnedInList).map((p) => ({
        code: p.code, name: p.name, exchange: p.exchange, enabled: enabled.has(p.code),
        contracts: p.contracts.map((c) => {
          const m = markets[c.symbol];
          return {
            symbol: c.symbol, name: m.name, kind: c.kind, main: c.main, last_price: m.last, price_tick: m.tick,
            walls: [...walls.values()].filter((w) => w.symbol === c.symbol && w.status === 'holding').length,
            alert_count: alerts.filter((a) => a.symbol === c.symbol).length,
          };
        }),
      }));
    },
    setEnabled(code, on) {
      const product = productOf(code);
      if (!product) return;
      product.pinnedInList = true;
      if (on) enabled.add(code); else enabled.delete(code);
    },
    alertsAfter(after) { return alerts.filter((a) => a.id > after && enabled.has(markets[a.symbol].product)); },
    wall(id) { const w = walls.get(id); return w ? wallView(w) : null; },
    outcome(id) {
      const a = alerts.find((x) => x.id === id);
      if (!a || Date.now() - a.ts_ms < 15_000) return null;
      const r = (lo, hi) => Math.round(lo + ((id * 9301 + 49297) % 233280) / 233280 * (hi - lo));
      const moves = { 5: r(-2, 3), 15: r(-3, 5), 60: r(-5, 8) };
      return a.type === 'wall' ? { moves, mfe: r(0, 8), mae: r(-5, 0), touched: id % 3 !== 0, broke: id % 4 === 0, pulled: id % 5 === 0 }
        : { moves, mfe: r(0, 8), mae: r(-5, 0) };
    },
    stats() {
      const out = {};
      for (const a of alerts) {
        const o = this.outcome(a.id);
        if (!o) continue;
        const s = out[a.symbol] ||= { trade: [], wall: [], trade_long: [], trade_short: [], wall_long: [], wall_short: [] };
        const kind = a.type === 'wall' ? 'wall' : 'trade';
        const isLong = a.side === 'buy' || a.side === 'bid';
        s[kind].push(o);
        s[`${kind}_${isLong ? 'long' : 'short'}`].push(o);
      }
      const side = (rows, wall) => {
        const res = { n: rows.length };
        for (const h of [5, 15, 60]) {
          const v = rows.map((o) => o.moves[h]);
          res[`win${h}`] = v.length ? v.filter((x) => x > 0).length / v.length : null;
          res[`avg${h}`] = v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
        }
        res.mfe = rows.length ? rows.reduce((a, o) => a + o.mfe, 0) / rows.length : null;
        res.mae = rows.length ? rows.reduce((a, o) => a + o.mae, 0) / rows.length : null;
        if (wall) {
          const t = rows.filter((o) => o.touched);
          res.touched = t.length;
          res.hold_rate = t.length ? t.filter((o) => !o.broke).length / t.length : null;
          res.pulled_rate = rows.length ? rows.filter((o) => o.pulled).length / rows.length : null;
        }
        return res;
      };
      for (const [k, s] of Object.entries(out)) {
        out[k] = { trade: side(s.trade), wall: side(s.wall, true), trade_long: side(s.trade_long), trade_short: side(s.trade_short),
          wall_long: side(s.wall_long, true), wall_short: side(s.wall_short, true), base_win15: 0.41, base_n: 120 };
      }
      return out;
    },
    market(symbol) {
      const m = markets[symbol];
      return {
        symbol, name: m.name, kind: m.kind, price_tick: m.tick, depth: depth(m), last_price: m.last,
        reference: m.ref, level_median: m.med, samples: m.samples, window_sec: params.window_sec, day_volume: m.dayVolume, last_trade: m.lastTrade || null,
        upper_limit: snap(m.base * 1.1, m.tick), lower_limit: snap(m.base * 0.9, m.tick),
        day_high: m.high ?? m.last, day_low: m.low ?? m.last,
        volume: [...m.volume].map(([price, v]) => ({ price, ...v })),
        big: alerts.filter((a) => a.type === 'trade' && a.symbol === symbol && a.ts_ms > Date.now() - 30 * 60_000),
        walls: [...walls.values()].filter((w) => w.symbol === symbol && w.status === 'holding').map(wallView),
        marks: [...walls.values()].filter((w) => w.symbol === symbol && (w.status === 'holding'
          || ((w.status === 'out' || (w.status === 'eaten' && Date.now() - w.end_ts < 2000))
            && Math.abs(w.price - m.last) <= 20 * m.tick)))
          .map((w) => ({ ...wallView(w), lost: w.status !== 'holding', ...(w.status === 'eaten' ? { eaten_ms: w.end_ts } : {}) }))
          .concat(lastEnded(symbol)),
      };
    },
    nameOf(symbol) { return markets[symbol] ? markets[symbol].name : symbol.split('.')[1]; },
    simulateTrade(symbol, ratio) {
      const list = Object.values(markets).filter((m) => enabled.has(m.product) && m.kind === 'future');
      return tradeAlert(symbol || pick(list).symbol, { ratio });
    },
    simulateWall(symbol, opts = {}) {
      const list = Object.values(markets).filter((m) => enabled.has(m.product) && m.kind === 'future');
      return createWall(symbol || pick(list).symbol, { age: params.wall_notify_hold_sec + 1, ...opts });
    },
  };
})();
