"""Run one explicitly selected SimNow ag2701 futures round trip."""
import argparse
from datetime import datetime, timedelta, timezone
from getpass import getpass
import json
from math import isfinite
from queue import Empty
from time import monotonic, sleep

from native_trader import NativeTrader
from simnow import LOCAL

SYMBOL = "ag2701"
EXCHANGE = "SHFE"
TZ = timezone(timedelta(hours=8))


def record(event, **fields):
    row = dict(time=datetime.now(TZ).isoformat(), event=event,
               instrument=f"{EXCHANGE}.{SYMBOL}", **fields)
    with (LOCAL / "ag2701-tests.jsonl").open("a", encoding="utf-8") as stream:
        stream.write(json.dumps(row) + "\n")
    print(event, fields, flush=True)


def quoted_price(trader, side, maximum_age=20):
    quote = trader.quote(SYMBOL, EXCHANGE)
    price = quote[side]
    now = datetime.now(TZ)
    stamp = datetime.strptime(quote["stamp"], "%H:%M:%S").time()
    observed = datetime.combine(now.date(), stamp, TZ)
    if observed > now:
        observed -= timedelta(days=1)
    age = (now-observed).total_seconds()
    if age > maximum_age or quote[side+"s"] < 1 or not isfinite(price) or not 0 < price < 100000 or price % 1:
        raise RuntimeError(f"No usable SimNow {side} price. Quote time {quote['stamp']}")
    return price


def fill(trader, ref):
    end = monotonic() + 15
    terminal = None
    while monotonic() < end:
        try:
            kind, order_ref, *fields = trader.order_events.get(timeout=max(0, end-monotonic()))
        except Empty:
            break
        if order_ref != ref:
            continue
        record(kind, ref=ref, fields=fields)
        if kind == "trade" and fields[2] == 1:
            return True
        if kind == "rejected":
            return False
        if kind == "order" and fields[0] in {"2", "4", "5"} and fields[1] == 0:
            terminal = fields[0]
            break
    if terminal:
        return False
    raise RuntimeError(f"Order {ref} outcome unknown. Reconcile in SimNow before placing more orders")


def cycle(trader):
    positions = trader.query("positions", "")
    sleep(1.15)
    orders = trader.query("orders", "")
    if any(row["symbol"] == SYMBOL and row["position"] for row in positions):
        raise RuntimeError("Existing ag2701 position")
    if any(row[0] == SYMBOL and row[4] not in {"0","2","4","5"} for row in orders):
        raise RuntimeError("Existing or unknown ag2701 order")
    sleep(1.15)
    trader.confirm_settlement()
    sleep(1.15)
    price = quoted_price(trader, "ask")
    ref = trader.place_ioc_limit(SYMBOL, EXCHANGE, "buy_open", price)
    record("open_requested", ref=ref, price=price)
    if not fill(trader, ref):
        record("open_not_filled")
        return
    sleep(1.15)
    try:
        for concession in (0, 3, 6):
            positions = [row for row in trader.query("positions", "") if row["symbol"] == SYMBOL]
            if not positions or sum(row["position"] for row in positions) != 1 or not any(
                row["direction"] == "2" and row["today"] == 1 and not row["frozen"]
                for row in positions
            ):
                raise RuntimeError("The one available long ag2701 position could not be reconciled")
            sleep(1.15)
            price = quoted_price(trader, "bid") - concession
            ref = trader.place_ioc_limit(SYMBOL, EXCHANGE, "sell_close", price, "today")
            record("close_requested", ref=ref, price=price)
            if fill(trader, ref):
                break
            sleep(1.15)
        else:
            raise RuntimeError("Three IOC close attempts did not fill")
    except (RuntimeError, TimeoutError, ValueError) as error:
        record("position_requires_attention", reason=str(error))
        raise
    sleep(1.15)
    positions = trader.query("positions", "")
    remain = sum(row["position"] for row in positions if row["symbol"] == SYMBOL)
    record("round_trip_complete" if remain == 0 else "position_requires_attention", remaining=remain)
    if remain:
        raise RuntimeError("SimNow still reports an ag2701 position")


def main(password=None, trade=False):
    config = json.loads((LOCAL / "simnow.json").read_text(encoding="utf-8-sig"))
    trader = NativeTrader(config)
    try:
        trader.login(password or getpass("SimNow password: "))
        record("native_login_ok")
        if trade:
            cycle(trader)
        else:
            for label in ("funds", "positions", "orders", "trades"):
                record("query_ok", query=label, rows=len(trader.query(label, "")))
                sleep(1.15)
    finally:
        trader.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--round-trip", action="store_true", help="Buy one ag2701, then sell to close today after a fill")
    main(trade=parser.parse_args().round_trip)
