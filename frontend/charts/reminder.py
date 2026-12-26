"""Local alert configuration and bounded in-memory event history."""
import json
import math
import os
import re
import threading
import time
from collections import deque
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

LOCK = threading.RLock()
PATH = Path(__file__).resolve().parents[2] / "runtime/structure-reminder.json"
rules = {}
events = deque(maxlen=200)
states = {}
issue = None
if PATH.exists():
    rules.update(json.loads(PATH.read_text()))


def persist():
    PATH.parent.mkdir(parents=True, exist_ok=True)
    temp = PATH.with_suffix(".tmp")
    temp.write_text(json.dumps(rules, ensure_ascii=False))
    os.replace(temp, PATH)


def sample(rule, stamp, price, tick):
    """Process each fresh quote once. Re-arm only after leaving the band."""
    now = time.time()
    key = rule["id"]
    period = rule.get("closePeriod", 0)
    if not period and abs(now - stamp) > 15:
        states.pop(key, None)
        return
    a, b = rule["a"], rule.get("b")
    target = a["price"]
    if b:
        target += (stamp-a["ts"]) * (b["price"]-target)/(b["ts"]-a["ts"])
    touch = rule.get("mode") == "touch" or rule["symbol"].startswith(("@spread:", "@otm:"))
    band = max(tick * 2, abs(target)*rule.get("pct", 0)/100) if not touch else 0
    if not touch and band <= 0:
        return
    delta = price-target
    old = states.get(key)
    if old and stamp <= old["ts"]:
        return
    first = not old or (not period and stamp-old["ts"] > 15)
    armed = True if first else old["armed"]
    history = [] if first else [(t,d) for t,d in old["history"] if stamp-t <= 5]
    crossed = not first and delta*old["delta"] <= 0 and delta != old["delta"]
    near = abs(delta) <= band or crossed
    fast = any(abs(d)-abs(delta) >= band for t,d in history if stamp-t >= 0.5) if not touch else False
    hit = (delta == 0 or crossed) if touch else near if rule["mode"] == "near" else (abs(delta) <= 3*band or crossed) and (fast or crossed and abs(old["delta"]-delta)>=band)
    if armed and hit and not first:
        events.appendleft(dict(id=key, symbol=rule["symbol"], stamp=stamp, price=price,
                               target=target, mode="touch" if touch else rule["mode"], page=rule["page"], panel=rule["panel"]))
        armed = False
    elif not hit and (abs(delta) > 0 if touch else abs(delta) > (2 if rule["mode"]=="near" else 4)*band):
        armed = True
    states[key] = dict(ts=stamp, delta=delta, history=(history+[(stamp,delta)])[-128:], armed=armed)


def derived_definition(symbol):
    match = re.fullmatch(r"@(spread|otm):(.+)", symbol)
    if not match:
        return None
    mode, value = match.groups()
    if mode == "otm":
        value = value.removesuffix("!legs")
    raw = mode == "otm" and value.endswith("!raw")
    legs = (value[:-4] if raw else value).split("~")
    if len(legs) not in ((2,) if mode == "spread" else (1, 2)) or len(set(legs)) != len(legs):
        raise ValueError("组合合约无效")
    sources, options = list(legs), []
    for leg in legs:
        pattern = r"([A-Z]+)\.([A-Za-z]+\d{3,4})" + (r"-?([CP])-?(\d+(?:\.\d+)?)" if mode == "otm" else "")
        part = re.fullmatch(pattern, leg)
        if not part:
            raise ValueError("组合合约无效")
        if mode == "otm":
            underlying = f"{part[1]}.{part[2]}"
            options.append((leg, underlying, part[3], float(part[4])))
            if not raw and underlying not in sources:
                sources.append(underlying)
    if len(options) == 2:
        products = [re.sub(r"\d+$", "", option[1]).lower() for option in options]
        if products[0] != products[1]:
            raise ValueError("虚值组合需要相同品种")
    return dict(mode=mode, legs=legs, sources=sources, options=options, raw=raw)


def derived_quote(definition, quotes):
    data = [quotes[symbol] for symbol in definition["sources"]]
    try:
        stamps = [datetime.fromisoformat(q.datetime).replace(tzinfo=ZoneInfo("Asia/Shanghai")).timestamp() for q in data]
        prices = {symbol: float(quotes[symbol].last_price) for symbol in definition["sources"]}
        ticks = [float(q.price_tick) for q in data if math.isfinite(float(q.price_tick)) and float(q.price_tick) > 0]
    except (TypeError, ValueError, AttributeError):
        return None
    if not ticks or max(stamps) - min(stamps) > 15 or not all(math.isfinite(price) for price in prices.values()):
        return None
    return min(stamps), derived_value(definition, prices), min(ticks)


def derived_value(definition, prices):
    if definition["mode"] == "spread":
        value = prices[definition["legs"][0]] - prices[definition["legs"][1]]
    else:
        value = 0
        for leg, underlying, side, strike in definition["options"]:
            intrinsic = 0 if definition["raw"] else max(0, prices[underlying]-strike if side == "C" else strike-prices[underlying])
            value += prices[leg] - intrinsic
    return value


def monitor(executor, get_api):
    cache = {}
    def pump(selected):
        api = get_api()
        definitions = {r["symbol"]: derived_definition(r["symbol"]) for r in selected}
        symbols = sorted({symbol for r in selected for symbol in
                          (definitions[r["symbol"]]["sources"] if definitions[r["symbol"]] else [r["symbol"]])})
        quotes = dict(zip(symbols, api.get_quote_list(symbols)))
        api.wait_update(deadline=time.time()+0.1)
        targets = {}
        needed = {(r["symbol"], int(r["source"])) for r in selected if r.get("anchor") is not None}
        for key in list(cache):
            if key not in needed:
                del cache[key]
        for symbol,period in needed:
            key = symbol, period
            old = cache.get(key)
            frame = old[0] if old else (api.get_kline_serial(symbol,period,data_length=10000) if period else api.get_tick_serial(symbol,data_length=10000))
            row = frame.iloc[-1]
            sig = (row.datetime,row.high,row.low) if period else (row.datetime,row.last_price)
            if not old or sig != old[1]:
                recent = frame[frame.datetime >= (time.time()-365*86400)*1e9]
                cache[key] = frame, sig, levels(recent, period)
            targets[key] = cache[key][2]
        closes = {}
        for rule in selected:
            period = rule.get("closePeriod")
            if not period:
                continue
            for symbol in definitions[rule["symbol"]]["sources"]:
                key = symbol, period
                if key not in closes:
                    frame = api.get_kline_serial(symbol, period, data_length=3)
                    closes[key] = {int(row.datetime): float(row.close)
                                   for row in frame.iloc[:-1].itertuples()
                                   if row.datetime > 0 and math.isfinite(row.close)}
        with LOCK:
            for rule in selected:
                if rules.get(rule["id"]) != rule:
                    continue
                definition = definitions[rule["symbol"]]
                period = rule.get("closePeriod")
                if definition and period:
                    sources = definition["sources"]
                    stamps = set.intersection(*(set(closes[s, period]) for s in sources))
                    for ns in sorted(stamps):
                        prices = {s: closes[s, period][ns] for s in sources}
                        stamp = ns / 1e9
                        if rule["id"] not in states and ns != max(stamps):
                            continue
                        sample(rule, stamp, derived_value(definition, prices), 0)
                    continue
                if definition:
                    combined = derived_quote(definition, quotes)
                    if combined is None:
                        states.pop(rule["id"], None)
                        continue
                    stamp, price, tick = combined
                else:
                    quote = quotes[rule["symbol"]]
                    if not quote.datetime or not math.isfinite(quote.last_price):
                        continue
                    stamp = datetime.fromisoformat(quote.datetime).replace(tzinfo=ZoneInfo("Asia/Shanghai")).timestamp()
                    price, tick = float(quote.last_price), float(quote.price_tick)
                if rule.get("anchor") is not None:
                    target = targets[rule["symbol"],int(rule["source"])].get(rule["anchor"])
                    if target is None:
                        states.pop(rule["id"], None)
                        continue
                    rule = {**rule,"a":{**rule["a"],"price":target}}
                sample(rule, stamp, price, tick)
    global issue
    while True:
        with LOCK:
            selected = list(rules.values())
        if selected:
            try:
                executor.submit(pump, selected, priority=0).result()
                issue = None
            except Exception as exc:
                issue = str(exc)
        time.sleep(0.25)


def levels(frame, period):
    """Same confirmed pivots, width, ordering and zone identity as Dynamic v2."""
    rows = frame[frame.datetime > 0]
    if period == 0:
        high = low = rows.last_price.to_numpy()
    else:
        high, low = rows.high.to_numpy(), rows.low.to_numpy()
    pivots = []
    for i in range(len(rows)-11, 9, -1):
        h, l = high[i], low[i]
        top = h == max(high[i-10:i+11])
        if top or l == min(low[i-10:i+11]):
            pivots.append((h if top else l, int(rows.datetime.iloc[i])/1e9))
            if len(pivots) == 20:
                break
    if not pivots:
        return {}
    width = (max(high[-300:])-min(low[-300:]))*.1
    zones = []
    for price, _ in pivots:
        lo = hi = price
        strength = 0
        for value, _ in pivots:
            if (hi-value if value<=lo else value-lo) <= width:
                if value<=lo:
                    lo=value
                else:
                    hi=value
                strength += 1
        overlap = next((z for z in zones if lo <= z[1] <= hi or lo <= z[0] <= hi), None)
        if overlap:
            if strength < overlap[2]:
                continue
            zones.remove(overlap)
        if strength >= 2:
            zones.append((lo,hi,strength))
            zones.sort(key=lambda z:-z[2])
            del zones[5:]
    return {next(t for v,t in reversed(pivots) if lo<=v<=hi):(lo+hi)/2 for lo,hi,_ in zones}
