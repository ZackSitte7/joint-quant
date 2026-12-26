// 真实数据源：与 MockSource 同样的同步接口，数据来自 server.py 的 /api/snapshot。
// 两路轮询：提醒和已打开面板的行情每 0.15 秒（lite，轻量）；品种树、挂单列表、参数每 1 秒（完整）。
(function () {
  const cache = { products: [], alerts: [], walls: {}, markets: {}, params: {}, catalog: [], connected: false, error: '',
    winrates: { recent: {}, all: {} }, outcomes: {}, recording: { on: false, events: 0 } };
  const wanted = new Set();
  const revs = new Map();      // 合约 -> 行情版本号，页面据此只重绘有新数据的面板
  let lastAlert = 0;
  const inflight = { lite: false, full: false };

  async function refresh(lite = false) {
    const kind = lite ? 'lite' : 'full';
    if (inflight[kind]) return;
    inflight[kind] = true;
    try {
      const query = new URLSearchParams({ after: String(lastAlert), symbols: [...wanted].join(',') });
      if (lite) query.set('lite', '1');
      const response = await fetch(`/api/snapshot?${query}`, { cache: 'no-store' });
      const data = await response.json();
      if (!lite) {
        cache.products = data.products;
        cache.walls = data.walls;
        cache.winrates = data.winrates || cache.winrates;
        Object.assign(cache.outcomes, data.outcomes || {});
        Object.assign(cache.params, data.params);
      }
      cache.connected = data.connected;
      cache.collecting = !!data.collecting;   // 早盘开盘 10 分钟只收集数据
      if (data.recording) cache.recording = data.recording;
      cache.error = data.error;
      const previousAlert = lastAlert;
      for (const alert of data.alerts) {
        if (alert.id <= lastAlert) continue;     // 两路轮询可能拿到同一条
        cache.alerts.push(alert);
        lastAlert = alert.id;
      }
      if (cache.alerts.length > 5000) cache.alerts.splice(0, cache.alerts.length - 5000);
      for (const [symbol, market] of Object.entries(data.markets)) {
        if (!wanted.has(symbol)) continue;       // 请求途中已关闭的面板
        cache.markets[symbol] = market;
        revs.set(symbol, (revs.get(symbol) || 0) + 1);
      }
      if (lastAlert > previousAlert) dispatchEvent(new Event('largeorder-alerts'));
    } catch (error) {
      cache.connected = false;
      cache.error = `页面与服务断开：${error.message}`;
    } finally {
      inflight[kind] = false;
    }
  }

  const ready = (async () => {
    try { cache.catalog = await (await fetch('/api/catalog')).json(); } catch (_) { cache.catalog = []; }
    await refresh();
    setInterval(() => refresh(true), 150);
    setInterval(refresh, 1000);
  })();

  const skeleton = (symbol) => ({
    symbol, name: symbol.split('.')[1], kind: 'future', price_tick: 1, last_price: null,
    depth: { bids: [], asks: [], last_price: null }, reference: null, samples: 0, level_median: null,
    volume: [], big: [], walls: [],
  });

  window.LiveSource = {
    live: true,
    ready,
    params: cache.params,
    status() { return { connected: cache.connected, error: cache.error, collecting: cache.collecting }; },
    catalog() { return cache.catalog; },
    products() { return cache.products; },
    async setEnabled(code, on, exchange) {
      const hit = cache.catalog.find((p) => p.code === code);
      const response = await fetch('/api/products', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, exchange: exchange || (hit && hit.exchange), enabled: on }),
      });
      const result = await response.json();
      await refresh();
      return result;
    },
    async saveParams(params) {
      const response = await fetch('/api/params', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params),
      });
      const result = await response.json();
      Object.assign(cache.params, result.params || {});
      return result;
    },
    alertsAfter(after) { return cache.alerts.filter((a) => a.id > after); },
    wall(id) { return cache.walls[id] || null; },
    // 胜率（按品种：期货 bu、期权 bu_opt）：kind = trade 成交延续 / wall 挂单守住
    winrates(range) { return cache.winrates[range] || {}; },
    winrate(key, kind) { return (cache.winrates.recent[key] || {})[kind] || null; },
    recording() { return cache.recording; },
    async setRecording(on) {
      const response = await fetch('/api/record', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on }),
      });
      const result = await response.json();
      cache.recording = result.recording || cache.recording;
      return cache.recording;
    },
    // 只记录这些品种（[] = 全部）；记录中途修改立即生效
    async setRecordCodes(codes) {
      const response = await fetch('/api/record', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ codes }),
      });
      const result = await response.json();
      cache.recording = result.recording || cache.recording;
      return cache.recording;
    },
    outcome(id) { return cache.outcomes[id] || null; },
    market(symbol) {
      if (!wanted.has(symbol)) { wanted.add(symbol); refresh(); }
      return cache.markets[symbol] || skeleton(symbol);
    },
    rev(symbol) { return revs.get(symbol) || 0; },
    release(symbol) { wanted.delete(symbol); delete cache.markets[symbol]; },
    nameOf(symbol) {
      for (const p of cache.products) {
        const c = p.contracts.find((x) => x.symbol === symbol);
        if (c) return c.name || symbol.split('.')[1];
      }
      return symbol.split('.')[1];
    },
  };
})();
