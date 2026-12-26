const localStorage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
}; /* Standalone demo. Keep all requests and rules local. */
const demoMarket = {
  rules: new Map(),
  items: [],
  mains: [],
  names: {},
  bars: new Map(),
};
function setMarket({ products, contract, day, period }) {
  const d = demoMarket;
  d.items = [];
  d.mains = [];
  d.bars.clear();
  const month = contract.symbol.match(/\d+/)[0].padStart(4, "2");
  for (const [name, code, base, tick] of products) {
    const exchange = { i: "DCE", m: "DCE", SR: "CZCE" }[code] || "SHFE";
    (d.names[exchange] ??= {})[code] = name;
    for (let i = 0; i < 3; i++) {
      const date = new Date(
        2000 + Number(month.slice(0, 2)),
        Number(month.slice(2)) - 1 + i,
        1,
      );
      const ym =
        String(date.getFullYear()).slice(-2) +
        String(date.getMonth() + 1).padStart(2, "0");
      const symbol = exchange + "." + code + (code === "SR" ? ym.slice(1) : ym);
      const future = {
        symbol,
        exchange,
        code,
        name,
        kind: "future",
        base: base + i * tick,
      };
      d.items.push(future);
      if (!i) d.mains.push(future);
      for (const option_type of ["C", "P"])
        for (let j = -6; j <= 6; j++) {
          const strike = base + j * tick,
            id = symbol + option_type + strike;
          const chosen = id.split(".")[1] === contract.symbol;
          const premium = chosen
            ? contract.price
            : tick * (1.7 - 0.18 * Math.abs(j));
          const value =
            premium +
            Math.max(
              0,
              (option_type === "C" ? 1 : -1) * (future.base - strike),
            );
          d.items.push({
            symbol: id,
            kind: "option",
            underlying: symbol,
            option_type,
            strike,
            base: value,
            exchange,
            code,
            name,
          });
          if (chosen) d.selection = { symbol: id, day, period };
        }
    }
  }
}
function demoSeries(q) {
  const d = demoMarket,
    symbol = q.get("symbol"),
    period = Number(q.get("period")) || 1;
  const item = d.items.find((x) => x.symbol === symbol),
    price = item?.base || 100;
  const end = q.get("to")
    ? Date.parse(q.get("to") + "T15:00:00+08:00") / 1000
    : Math.floor(Date.now() / 1000 / period) * period;
  const key = [
    symbol,
    period,
    end,
    d.selection.day,
    q.get("from"),
    q.get("days"),
  ].join("|");
  if (d.bars.has(key)) return d.bars.get(key);
  let seed =
    (item?.strike || price) +
    d.selection.day +
    period / 60 +
    Math.round(price * 10);
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const start = q.get("from")
    ? Date.parse(q.get("from") + "T09:00:00+08:00") / 1000
    : end - 86400 * (+q.get("days") || 1);
  const count = Math.min(
    6000,
    Math.max(1, Math.floor((end - start) / period) + 1),
  );
  const bars = [];
  let close = price;
  const session =
    period <= 900 &&
    period >= 60 &&
    !q.get("from") &&
    symbol === d.selection.symbol;
  const date = new Date(end * 1000 + 28800000);
  const midnight =
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) /
      1000 -
    28800;
  const perDay = 13500 / period;
  const size = session
    ? Math.max(1, Number(q.get("days") || 1)) * perDay
    : count;
  for (let j = 0; j < Math.min(size, 6000); j++) {
    let ts = end - j * period;
    if (session) {
      const mins = 225 - (((j % perDay) + 1) * period) / 60;
      ts =
        midnight -
        Math.floor(j / perDay) * 86400 +
        60 * (540 + mins + (mins >= 75 ? 15 : 0) + (mins >= 135 ? 120 : 0));
    }
    const amp =
      price *
      (item?.strike ? 0.026 : 0.00065) *
      Math.sqrt(Math.min(period / 60, 20));
    const open = Math.max(
      price * 0.15,
      close +
        amp * (rand() - 0.41) * 2 +
        (session && j < perDay ? 0 : (price - close) * 0.025),
    );
    bars.push({
      ts,
      open,
      high: Math.max(open, close) + rand() * amp,
      low: Math.max(0, Math.min(open, close) - rand() * amp),
      close,
      volume: 1 + ((j * 347) % 1200),
      source: "Quant",
    });
    close = open;
  }
  const result = {
    ok: true,
    bars: bars.reverse(),
    quote: {
      last_price: price,
      price_tick: 0.01,
      datetime: new Date(end * 1000).toISOString(),
    },
    history_status: "模拟行情",
  };
  if (d.bars.size > 50) d.bars.clear();
  d.bars.set(key, result);
  return result;
}
window.fetch = async (path, opt = {}) => {
  const u = new URL(path, "https://quant.invalid"),
    q = u.searchParams,
    d = demoMarket;
  let data = { ok: true };
  switch (u.pathname) {
    case "/api/status":
      data.ready = true;
      break;
    case "/api/product-names":
      data = d.names;
      break;
    case "/api/main-contracts":
      data.contracts = d.mains;
      break;
    case "/api/contracts": {
      const input = (q.get("q") || "").toLowerCase();
      const found = d.items.find((x) =>
        [x.symbol, x.symbol.split(".")[1]].some(
          (v) => v.toLowerCase() === input,
        ),
      );
      data.contracts = d.items.filter((x) =>
        found
          ? found.code === x.code
          : x.symbol.toLowerCase().includes(input) || x.name.includes(input),
      );
      data.requested_symbol = found?.symbol;
      break;
    }
    case "/api/contract-specs":
      data.specs = Object.fromEntries(
        d.items.map((x) => [
          x.symbol,
          { price_tick: 0.01, volume_multiple: 10 },
        ]),
      );
      break;
    case "/api/option-quotes":
      data.quotes = Object.fromEntries(
        d.items.map((x, i) => [
          x.symbol,
          { volume: 5000 - i, last_price: x.base },
        ]),
      );
      break;
    case "/api/bars":
      data = d.tape?simBars(d.tape,q.get("symbol"),+q.get("period")):demoSeries(q);
      break;
    case "/api/reminders": {
      const r = JSON.parse(opt.body || "{}");
      if (opt.method === "POST") d.rules.set(r.id, r);
      if (opt.method === "DELETE") d.rules.delete(r.id);
      data.rules = [...d.rules.values()];
      data.events = [];
      break;
    }
    default:
      data.events = [];
  }
  return Response.json(data);
};
