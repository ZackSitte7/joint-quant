"""自动名单的纯逻辑：涨跌双向、期权可交易性、到期必看。"""
import math
from datetime import datetime
from zoneinfo import ZoneInfo

TZ = ZoneInfo("Asia/Shanghai")


def number(q, key, default=0):
    value = getattr(q, key, default)
    return float(value) if isinstance(value, (int, float)) and math.isfinite(value) else default


def expiry_day(q):
    ts = number(q, "expire_datetime")
    return datetime.fromtimestamp(ts, TZ).date().isoformat() if ts > 0 else None


def at_limit(q):
    price, tick = number(q, "last_price"), number(q, "price_tick")
    return price > 0 and tick > 0 and any(number(q, key) > 0 and abs(price - number(q, key)) < tick / 2
                                         for key in ("upper_limit", "lower_limit"))


def choose(symbols, quotes, count, today, option=False, required=()):
    mandatory, ranked = [], []
    for symbol in symbols:
        q = quotes.get(symbol)
        if q is None or at_limit(q) or bool(getattr(q, "expired", False)):
            continue
        if expiry_day(q) == today or symbol in required:
            mandatory.append(symbol)
            continue
        price, base = number(q, "last_price"), number(q, "pre_settlement")
        if price <= 0 or base <= 0 or number(q, "volume") <= 0:
            continue
        if option:
            bid, ask, tick = number(q, "bid_price1"), number(q, "ask_price1"), number(q, "price_tick")
            if number(q, "volume") < 100 or bid <= 0 or ask < bid or (ask - bid) > (ask + bid) * 0.1 or base < tick * 10:
                continue
        ranked.append((symbol, (price - base) / base))
    up = sorted((r for r in ranked if r[1] > 0), key=lambda r: (-r[1], r[0]))
    down = sorted((r for r in ranked if r[1] < 0), key=lambda r: (r[1], r[0]))
    half = count // 2
    picked = [s for s, _ in up[:half] + down[:half]]
    for symbol, _ in sorted(ranked, key=lambda r: (-abs(r[1]), r[0])):
        if len(picked) >= count:
            break
        if symbol not in picked:
            picked.append(symbol)
    return list(dict.fromkeys(mandatory + picked))


def calendar_view(quotes, today):
    rows = []
    for symbol, q in quotes.items():
        day = expiry_day(q)
        if day and day >= today:
            rows.append({"symbol": symbol, "date": day,
                         "kind": "期权到期" if getattr(q, "ins_class", "") == "OPTION" else "合约到期",
                         "source": "天勤 expire_datetime"})
        ts = number(q, "last_exercise_datetime")
        if ts > 0:
            exercise = datetime.fromtimestamp(ts, TZ).date().isoformat()
            if exercise >= today and exercise != day:
                rows.append({"symbol": symbol, "date": exercise, "kind": "最后行权日", "source": "天勤 last_exercise_datetime"})
    rows.sort(key=lambda r: (r["date"], r["symbol"], r["kind"]))
    future = next((r["date"] for r in rows if r["date"] > today), None)
    return {"today": [r for r in rows if r["date"] == today],
            "next": [r for r in rows if r["date"] == future],
            "delivery_note": "交割日期待交易所日历核实；到期日不等于交割日"}


def in_trading_hours(now=None) -> bool:
    """是否在交易时段（含开盘前后几分钟）：日盘 08:55–11:35、13:25–15:05，夜盘 20:55–次日 02:35。
    用来决定能不能断开重连（释放取消的订阅）——交易时段不重连。"""
    now = now or datetime.now(TZ)
    hm = now.hour * 60 + now.minute
    return (8 * 60 + 55 <= hm <= 11 * 60 + 35) or (13 * 60 + 25 <= hm <= 15 * 60 + 5) \
        or hm >= 20 * 60 + 55 or hm <= 2 * 60 + 35
