"""Multi-product futures and options ladders with native SimNow order routing."""
from datetime import datetime, timedelta, timezone
from credentials import password_for
import json
from pathlib import Path
from math import isfinite
from typing import NamedTuple
from queue import Empty
from threading import Event, Lock, Thread
from time import perf_counter as monotonic, sleep, time
import os
import sys
import webbrowser

from dotenv import load_dotenv
from flask import Flask, Response, jsonify, request
from werkzeug.serving import make_server
from tqsdk import TqApi, TqAuth

from native_trader import NativeTrader, QueryBusy
from contextlib import ExitStack
from simnow import LOCAL

HERE = Path(__file__).resolve().parents[1]
from ladder_depth import snapshot
from contracts.contract_catalog import catalog, IDENT
from api.workspace import workspace, load_calendar
from market.chart_feed import ChartFeed
from flask import redirect
from market.silver_hours import silver_session
sys.path.insert(0, str(HERE.parent))
from core.tick_normalizer import infer_side

TZ = timezone(timedelta(hours=8))
EXCHANGE = "SHFE"
SYMBOLS = tuple(f"ag270{month}" for month in range(1, 8))
ORIGIN = "http://127.0.0.1:5353"
app = Flask(__name__, static_folder=str(HERE.parent / "frontend/web"), static_url_path="/web")
app.register_blueprint(catalog)
app.register_blueprint(workspace)
books = {}
instruments = {s: EXCHANGE for s in SYMBOLS}
listed_codes = set()
watch_times = {}
watch_lock = Lock()


@app.post("/api/watch")
def watch():
    if request.host != "127.0.0.1:5353" or request.headers.get("Origin") != ORIGIN:
        return jsonify(error="来源无效"),403
    codes = request.get_json(silent=True)
    if not isinstance(codes,list) or len(codes)>40 or not all(
            isinstance(x,str) and IDENT.fullmatch(x) for x in codes):
        return jsonify(error="无效合约"),400
    if not listed_codes:
        return jsonify(error="行情目录连接中"),503
    return jsonify(missing=subscribe_codes(codes))


def subscribe_codes(codes):
    missing = []
    with watch_lock:
        for code in codes:
            exchange,symbol = code.split(".",1)
            if code not in listed_codes or instruments.get(symbol,exchange)!=exchange:
                missing.append(code)
                continue
            instruments[symbol]=exchange
            order_locks.setdefault(symbol,Lock())
            watch_times[code]=monotonic()
    return missing


def valid_tick(symbol,price):
    tick = books.get(symbol,{}).get("tick",1 if symbol in SYMBOLS else 0)
    return tick>0 and abs(price/tick-round(price/tick)) < 1e-7


account = {}
account_ready = False
market = "connecting"
connection_phase = "connecting"
trader = None
trade_lock = Lock()
order_locks = {symbol: Lock() for symbol in SYMBOLS}
query_lock = Lock()
urgent = Event()
lookup_lock = Lock()
account_changed = Event()
query_ms = {}
defer_until = 0.
quiet_until = 0.
journal = {}
events = []
last_query = 0.
active_query = None
position_version = 0
funds_version = 0
position_snapshot = None
refresh_positions = Event()
positions_idle = Event()
positions_idle.set()


def invalidate_positions(symbol=None, *, funds_only=False):
    global position_version, position_snapshot
    position_version += 1
    account_changed.set()
    # Every report affects funds. Only fills and closing orders can
    # change holdings or frozen lots. Unknown reports invalidate all.
    if funds_only:
        return
    if symbol and position_snapshot:
        stamp, rows, *excluded = position_snapshot
        position_snapshot = stamp, rows, (excluded[0] if excluded else set()) | {symbol}
    else:
        position_snapshot = None
    refresh_positions.set()


def apply_report(row):
    """Apply cumulative executions once, even when ORDER precedes TRADE."""
    global position_snapshot, account
    if not position_snapshot or "_applied" not in row:
        return False
    stamp, rows, *excluded = position_snapshot
    symbol = row["symbol"]
    if excluded and symbol in excluded[0]:
        return False
    filled = max(row["filled"], sum(f["lots"] for f in row["fills"]))
    delta = filled - row["_applied"]
    closing = row["bucket"] is not None
    reserved = (row["lots"]-filled if closing and row["status"] not in
                {"0","2","4","5","reject"} else 0)
    freeze = reserved - row["_reserved"]
    if delta < 0 or filled > row["lots"]:
        return False
    if not delta and not freeze:
        return True
    direction = "2" if (row["side"] == "buy") != closing else "3"
    if closing and instruments.get(symbol) not in {"SHFE","INE"}:
        return False  # Combined positions need the broker's frozen-lot breakdown.
    bucket = "2" if row["bucket"] == "previous" else "1"
    rows = [r.copy() for r in rows]
    matches = [r for r in rows if r["symbol"] == symbol and r["direction"] == direction
               and r["hedge"] == "1" and r["bucket"] == bucket]
    if not matches and not closing:
        matches.append(dict(symbol=symbol, exchange=instruments[symbol], direction=direction,
                            hedge="1", bucket=bucket, position=0, today=0, frozen=0))
        rows.append(matches[0])
    if len(matches) != 1:
        return False
    pos = matches[0]
    change = -delta if closing else delta
    pos["position"] += change
    pos["frozen"] += freeze
    if bucket == "1":
        pos["today"] += change
    if not 0 <= pos["frozen"] <= pos["position"]:
        return False
    if delta:
        pos["open_cost"] = None
    rows = [r for r in rows if r["position"]]
    row["_reserved"], row["_applied"] = reserved, filled
    position_snapshot = (stamp, rows, *excluded)
    account = {**account, "positions": rows}
    return True


def trade_event(row, kind, received, **extra):
    cancel = row.get("_cancel") if kind == "canceled" else None
    started, click_id = cancel or (row["_received"], row["click_id"])
    elapsed = round(max(0, received-started)*1000)
    events.append(dict(id=(events[-1]["id"]+1 if events else 1), kind=kind,
        query_at_send=row.get("_query_at_cancel" if cancel else "query_at_send"),
        ref=row["ref"], symbol=row["symbol"], side=row["side"], action=row["action"],
        bucket=row["bucket"], price=row["price"], ms=elapsed, click_id=click_id, **extra))
    del events[:-200]


def report_timing(row, status, callback, received):
    cancel = status == "5" and row.get("_cancel")
    op = "X" if cancel else "B"
    times = getattr(trader, "request_times", {}).get((op, row["ref"]))
    if not times:
        return
    base = cancel[0] if cancel else row["_received"]
    start, end = times
    if not base <= start <= end <= callback <= received:
        return
    key = "cancel_trace" if cancel else "first_trace"
    trace = {k:round(v*1000, 3) for k,v in (
        ("before_api", start-base), ("api_call", end-start),
        ("await_callback", callback-end), ("readback", received-callback))}
    row.setdefault(key, trace)
    if not cancel and status in {"0","1","2","3","4","5"}:
        row.setdefault("ack_trace", trace)


def track_changes():
    global quiet_until
    while trader:
        try:
            event, ref, *fields, received = trader.order_events.get_nowait()
        except Empty:
            return
        # Leave room for an immediate cancel or a second fill before pulling funds.
        quiet_until = min(received + .18, defer_until)
        row = journal.get(ref)
        if not row:
            invalidate_positions()
            continue
        if event == "order":
            if len(fields) >= 5:
                report_timing(row, fields[0], fields[4], received)
            old = row["status"]
            row.setdefault("first_ms", round(max(0, received-row["_received"])*1000))
            row.setdefault("first_status", fields[0])
            row.update(status=fields[0], filled=fields[1], remaining=fields[2])
            if fields[0] in {"0","1","2","3","4","5"} and row.get("ack_ms") is None:
                row["ack_ms"] = round(max(0, received-row["_received"])*1000)
                row["confirm_ms"] = max(0, row["ack_ms"]-row["first_ms"])
            if fields[0] in {"1","3"} and not row.get("rested"):
                row["rested"] = True
                trade_event(row,"working",received)
            if fields[0] == "5" and old != "5":
                trade_event(row,"canceled",received, silent=bool(row.get("_replace")))
        elif event == "trade":
            trade_id, price, lots, day, stamp = fields
            if not any(fill["id"] == trade_id for fill in row["fills"]):
                row["fills"].append(dict(id=trade_id, price=price, lots=lots, date=day, time=stamp))
                trade_event(row,"filled",received,fill_price=price,lots=lots)
        elif event == "rejected":
            row.update(status="reject", error=fields[0])
        invalidate_positions(row.get("symbol"), funds_only=apply_report(row))


def interactive_pending():
    global defer_until
    if urgent.is_set() or monotonic() < quiet_until:
        return True
    if monotonic() >= defer_until:
        return False
    if not trade_lock.acquire(blocking=False):
        return True
    try:
        track_changes()
        if any(r["status"] not in {"0","2","4","5","reject"} and
               (r.get("canceling") or r.get("ack_ms") is None) for r in journal.values()):
            return True
        if monotonic() < quiet_until:
            return True
        defer_until = 0.
        return False
    finally:
        trade_lock.release()


class FundsDue(Exception):
    """Reschedule a waiting background query after an order event."""


def query(label, *, background=False, timing=None):
    global last_query, active_query
    deadline, backoff = monotonic()+12, .04
    while True:
        if background and interactive_pending():
            sleep(.01)
            continue
        with query_lock:
            if background and interactive_pending():
                continue
            if background:
                with trade_lock:
                    track_changes()
                    if label == "funds":
                        if timing is not None:
                            timing["version"] = position_version
                    elif account_ready and funds_version != position_version:
                        raise FundsDue
            if background and label == "positions":
                positions_idle.clear()
            last_query = monotonic()
            active_query = label
            try:
                try:
                    result = trader.query(label, "")
                finally:
                    active_query = None
            except QueryBusy:
                if background and label == "positions":
                    positions_idle.set()
                if monotonic() >= deadline:
                    raise TimeoutError("Query capacity unavailable")
            else:
                query_ms[label] = round((monotonic()-last_query)*1000, 1)
                if timing is not None and label == "positions":
                    timing["position_ms"] = query_ms[label]
                return result
        # Release the channel while the API refuses read-only requests.
        sleep(backoff)
        backoff = min(.25, backoff*2)


def cached_positions(symbol, background, timing):
    # Caller holds trade_lock. Uncertain contracts always require reconciliation.
    if position_snapshot:
        stamp, rows, *excluded = position_snapshot
        age = monotonic()-stamp
        if age < (1 if background else (10 if symbol else 3)) and (not excluded or (symbol and symbol not in excluded[0])):
            if timing is not None:
                timing["snapshot_ms"] = round(age*1000)
            return rows, position_version


def read_positions(background=False, timing=None, symbol=None):
    global position_snapshot, account
    while True:
        with trade_lock:
            track_changes()
            cached = cached_positions(symbol, background, timing)
            if cached:
                return cached
            if background or positions_idle.is_set():
                version = position_version
                break
        # Join only an actual query, never a background rate-limit wait.
        started = monotonic()
        if not positions_idle.wait(13):
            raise TimeoutError("Position query still pending")
        if timing is not None:
            timing["joined_ms"] = round((monotonic()-started)*1000)
    try:
        rows = query("positions", background=background, timing=timing)
        with trade_lock:
            track_changes()
            if version == position_version and not any(
                    r["status"] in {"sent", "a"} for r in journal.values()):
                for r in journal.values():
                    if "_applied" in r:
                        r["_applied"] = max(r["filled"], sum(f["lots"] for f in r["fills"]))
                        r["_reserved"] = (r["lots"]-r["_applied"] if r["bucket"] and
                                          r["status"] in {"1","3"} else 0)
                position_snapshot = monotonic(), rows
                account = {**account, "positions": rows}
                refresh_positions.clear()
            return rows, version
    finally:
        if background:
            positions_idle.set()


def reconnect():
    global trader, account, account_ready
    with ExitStack() as locks:
        for lock in list(order_locks.values()):
            locks.enter_context(lock)
        locks.enter_context(trade_lock)
        account_ready = False
        track_changes()
        if trader.process.poll() != 4 or any(
                row["status"] not in {"0", "2", "4", "5", "reject"}
                for row in journal.values()):
            return False
        if any(row[4] not in {"0", "2", "4", "5"} for row in account.get("orders", [])):
            return False
        replacement = NativeTrader(trader.config, timed_events=True)
        try:
            replacement.login(password_for(trader.config))
            replacement.confirm_settlement()
        except (RuntimeError, TimeoutError, OSError, ValueError):
            replacement.close()
            return False
        trader = replacement
        # References are scoped to a CTP session. Reload history before enabling trading.
        journal.clear()
        events.clear()
        account = {}
        query_ms.clear()
        invalidate_positions()
        return True


def read_funds():
    global account, funds_version
    stamp = {}
    rows = query("funds", background=True, timing=stamp)
    with trade_lock:
        track_changes()
        account = {**account, "funds": rows}
        funds_version = stamp["version"]


def refresh_account():
    global account, account_ready, connection_phase
    history_due = {"orders": 0., "trades": 0.}
    reconnects = []
    while True:
        if not trader.online:
            account_ready = False
            print("SimNow bridge exited", trader.process.poll(), flush=True)
            reconnects = [t for t in reconnects if monotonic()-t < 600]
            if len(reconnects) >= 3 or not (LOCAL/"simnow.dpapi").exists():
                return
            sleep(3)
            if not reconnect():
                return
            reconnects.append(monotonic())
        try:
            account_changed.clear()
            for label in ("funds", "positions", "orders", "trades"):
                if label == "funds":
                    read_funds()
                    continue
                if label in history_due and account_ready:
                    # History is a full-day download. During bursts use the live
                    # order journal instead of competing with position queries.
                    if (monotonic() < history_due[label] or refresh_positions.is_set()
                            or any(monotonic()-r["_received"] < 10 for r in journal.values())):
                        continue
                if label == "positions" or refresh_positions.is_set():
                    read_positions(background=True)
                if label != "positions":
                    rows = query(label, background=True)
                    with trade_lock:
                        account = {**account, label: rows}
                    if label in history_due:
                        history_due[label] = monotonic() + 30
                        if account_ready:
                            break
            account_ready = len(account) == 4
            connection_phase = "ready" if account_ready else "syncing"
            # A report consumed by read_funds is already covered. Do not
            # immediately repeat the same query. Never lose a newer report.
            with trade_lock:
                if funds_version == position_version:
                    account_changed.clear()
            account_changed.wait(2 if not account.get("positions") else .75)
        except FundsDue:
            continue
        except (TimeoutError, RuntimeError):
            connection_phase = "error"
            account_ready = False
            with trade_lock:
                invalidate_positions()
            sleep(4)


def update_tape(previous, book):
    """Keep the last 32 volume changes per instrument, newest first."""
    if not previous or previous.get("status") != "quoted" or book["volume"] < previous["volume"]:
        return []
    tape = previous.get("tape", [])
    size = book["volume"] - previous["volume"]
    if not size or not book["last"]:
        return tape
    side, _ = infer_side(book["last"], previous["last"],
                         previous["bid"][0][0] if previous["bid"] else None,
                         previous["ask"][0][0] if previous["ask"] else None,
                         tape[0][2] if tape else "unknown")
    return [[book["last"], size, side], *tape[:31]]


def quote_worker():
    global market, listed_codes
    load_dotenv(HERE.parent / ".env")
    try:
        with TqApi(auth=TqAuth(os.environ["TQSDK_USERNAME"], os.environ["TQSDK_PASSWORD"]),
                   disable_print=True) as api:
            defaults = {f"{EXCHANGE}.{symbol}" for symbol in SYMBOLS}
            listed_codes = set(api.query_quotes(ins_class=["FUTURE","OPTION"],expired=False))
            for code in defaults-listed_codes:
                books[code.split(".",1)[1]] = {"status":"not_listed"}
            quotes, pending, retry = {}, {}, {}
            async def subscribe(code):
                return await api.get_quote(code)
            async def calendar_task():
                try:
                    await load_calendar(api,listed_codes)
                except Exception as error:
                    print("Calendar unavailable:",type(error).__name__,flush=True)
            api.create_task(calendar_task())
            chart_feed=ChartFeed(api,listed_codes)
            market = "ready"
            while True:
                now = monotonic()
                with watch_lock:
                    wanted = (defaults & listed_codes) | {k for k,v in watch_times.items() if now-v<90}
                for code in wanted-quotes.keys()-pending.keys():
                    if now>=retry.get(code,0):
                        pending[code]=api.create_task(subscribe(code))
                for code,task in list(pending.items()):
                    if task.done():
                        del pending[code]
                        try:
                            quotes[code]=task.result()
                        except Exception:
                            retry[code]=now+10
                for code,q in list(quotes.items()):
                    exchange,symbol=code.split(".",1)
                    if code not in wanted:
                        quotes.pop(code)
                        books.pop(symbol,None)
                        continue
                    stamp,last,volume,lower,upper,prev,_,*depth=snapshot(q)
                    tick,multiple=q.price_tick,q.volume_multiple
                    if not stamp or not all(isfinite(v) and v>0 for v in (tick,multiple)):
                        continue
                    anchor=last or next((v for v in depth[:4:2] if v>0),prev)
                    book=dict(status="quoted",stamp=stamp,last=last,valid_last=isfinite(q.last_price) and 0<=q.last_price<1e12,anchor=anchor,volume=volume,
                        bid=[[p,n] for p,n in zip(depth[0::4],depth[1::4]) if p and n],
                        ask=[[p,n] for p,n in zip(depth[2::4],depth[3::4]) if p and n],
                        lower=lower,upper=upper,tick=tick,multiplier=multiple,exchange=exchange)
                    book["tape"]=update_tape(books.get(symbol), book)
                    books[symbol]=book
                chart_feed.pump()
                api.wait_update(deadline=time()+0.2)
    except Exception as error:
        market = "error " + type(error).__name__


def action_for(side, mode, lots, positions):
    opposite = "3" if side == "buy" else "2"
    holding = [row for row in positions if row["direction"] == opposite and row["position"] > 0]
    if mode == "open" or (mode == "auto" and not holding):
        return side+"_open", None
    if holding and (holding[0].get("exchange") or instruments.get(holding[0].get("symbol"),EXCHANGE)) not in {"SHFE","INE"}:
        if sum(max(0,r["position"]-r["frozen"]) for r in holding if r["hedge"]=="1")>=lots:
            return side+"_close","combined"
        raise ValueError("可平手数不足")
    for bucket, pos_date in (("today", "1"), ("previous", "2")):
        available = sum(max(0, row["position"]-row["frozen"]) for row in holding
                        if row["hedge"] == "1" and row["bucket"] == pos_date)
        if available >= lots:
            return side+"_close", bucket
    raise ValueError("可平手数不足，或所需手数跨平今和平昨")


@app.get("/")
def index():
    if "practice" in request.args:
        return app.send_static_file("index.html")
    return redirect("/Quant/baseline/index.html")


@app.get("/classic")
def classic():
    return app.send_static_file("index.html")


def connection_state():
    if trader and trader.online and account_ready:
        return "ready"
    if not silver_session(datetime.now(TZ)):
        return "closed"
    if trader and trader.online:
        return "syncing" if connection_phase != "error" else "error"
    return "error" if connection_phase != "connecting" else "connecting"


@app.get("/api/state")
def state():
    if trade_lock.acquire(blocking=False):
        try:
            track_changes()
        finally:
            trade_lock.release()
    return jsonify(connection=connection_state(), replace_mode="A", symbols=list(books), books=books.copy(), market=market,
                   connected=bool(trader and trader.online and account_ready), account=live_account(),
                   funds_pending=funds_version != position_version,
                   query_ms=query_ms.copy(), events=events[:],
                   journal=[{k:v for k,v in row.items() if not k.startswith("_")}
                            for row in list(journal.values())[-100:]])


def live_account():
    view = account
    if not trader or not journal:
        return view
    orders = list(view.get("orders", []))
    fills = list(view.get("trades", []))
    indices = {(r[0], r[1], r[2], r[3]): i for i, r in enumerate(orders)}
    seen = {(r[0], r[1]) for r in fills}
    for row in list(journal.values()):
        key = row["symbol"], str(trader.front_id), str(trader.session_id), row["ref"]
        side = "0" if row["side"] == "buy" else "1"
        offset = {None: "0", "today": "3", "previous": "4", "combined":"1"}[row["bucket"]]
        if row["status"] not in ("sent", "reject"):
            record = [*key, row["status"], side, offset, str(row["price"]),
                      str(row["lots"]), str(row["filled"])]
            if key in indices:
                i = indices[key]
                orders[i] = record + orders[i][10:]
            else:
                orders.append(record + ["-"])
        for f in row["fills"]:
            if (row["symbol"], f["id"]) not in seen:
                fills.append([row["symbol"], f["id"], side, offset,
                              str(f["price"]), str(f["lots"]), f["time"]])
    return {**view, "orders": orders, "trades": fills}


def stream_inputs():
    # Books and account rows are replaced on write. Journal entries can change
    # in place, including a cancel request before its first exchange report.
    return (books.copy(), market, account, account_ready, connection_state(),
            position_version, funds_version, query_ms.copy(), len(journal),
            tuple((r["ref"], r.get("canceling"), r.get("local_ack_ms")) for r in list(journal.values())[-100:]))


@app.get("/api/stream")
def stream():
    def updates():
        previous = inputs = None
        heartbeat = monotonic()
        while True:
            current = previous
            if trade_lock.acquire(blocking=False):
                try:
                    track_changes()
                    next_inputs = stream_inputs()
                finally:
                    trade_lock.release()
                if inputs != next_inputs:
                    with app.app_context():
                        current = state().get_data().strip()
                    inputs = next_inputs
            if current != previous:
                yield b"data: " + current + b"\n\n"
                previous = current
            elif monotonic()-heartbeat > 10:
                yield b": heartbeat\n\n"
                heartbeat = monotonic()
            current_trader = trader
            if current_trader:
                current_trader.report_ready.wait(.025)
                current_trader.report_ready.clear()
            else:
                sleep(.025)
    return Response(updates(), mimetype="text/event-stream", headers={"Cache-Control": "no-store"})


def quote_error(symbol, price):
    try:
        book = books.get(symbol, {})
        stamp = datetime.fromisoformat(book.get("stamp", "")).replace(tzinfo=TZ)
        if not 0 <= (datetime.now(TZ)-stamp).total_seconds() <= 8:
            return jsonify(error="行情已停更，请等待最新报价"), 409
        lower, upper = book.get("lower", 0), book.get("upper", 0)
        if not 0 < lower < upper:
            return jsonify(error="涨跌停价尚未同步"), 409
        if not lower <= price <= upper:
            return jsonify(error="所选价位超出涨跌停范围"), 409
    except (TypeError, ValueError):
        return jsonify(error="该合约暂无可用盘口"), 409


def prepare_replace(symbol, side, price, payload, received):
    # Serialize requests for this contract. Release trade_lock between reports.
    with trade_lock:
        error = quote_error(symbol, price)
        if error:
            return error
        track_changes()
        active = [r for r in journal.values() if r["symbol"] == symbol
                  and r["status"] not in {"0","2","4","5","reject"}]
        same = [r for r in active if r["side"] == side]
        if any(r["side"] != side and (price >= r["price"] if side == "buy" else price <= r["price"])
               for r in active):
            return jsonify(error="价格与自己的反向挂单交叉，请调整价位"), 409
        if len(same)>1 or ("replace_ref" in payload and payload["replace_ref"] != (same[0]["ref"] if same else None)):
            return jsonify(error="同向委托已变化，请核对后重新点价"), 409
        if not same:
            return
        row = same[0]
        if row["price"] == price:
            return jsonify(error="该价位已有同方向委托"), 409
        if row["status"] not in {"1","3"} or row.get("canceling"):
            return jsonify(error="上一笔委托尚未确认，请稍后重试"), 409
        filled = row["filled"]
        if filled or row["fills"]:
            return jsonify(error="原委托已部分成交，请核对剩余手数后手动处理"), 409
        defer_background()
        try:
            row["_query_at_cancel"] = active_query
            trader.cancel(symbol, instruments[symbol], trader.front_id, trader.session_id, row["ref"])
        except (RuntimeError, TimeoutError):
            return jsonify(error="撤单状态未知，未发新单，请核对委托"), 503
        row["canceling"] = row["_replace"] = True
        row["_cancel"] = (received, str(payload.get("click_id",""))[:80])
    deadline = monotonic()+3
    while monotonic()<deadline:
        with trade_lock:
            track_changes()
            if row["filled"] != filled or row["fills"] or row["status"] in {"0","2","4","reject"}:
                return jsonify(error="原委托成交或异常结束，未发新单，请核对"), 409
            if row["status"] == "5":
                return
        if hasattr(trader, "report_ready"):
            trader.report_ready.wait(.01)
            trader.report_ready.clear()
        else:
            sleep(.01)
    return jsonify(error="未确认撤单，未发新单，请核对委托"), 409


@app.post("/api/order")
def order():
    if request.host != "127.0.0.1:5353" or request.headers.get("Origin") != ORIGIN:
        return jsonify(error="来源无效"), 403
    payload = request.get_json(silent=True)
    return place_order(payload)


def place_order(payload):
    global account_ready
    received = monotonic()
    if not isinstance(payload, dict):
        return jsonify(error="无效请求"), 400
    symbol, side, mode, price, lots = (payload.get(key) for key in ("symbol","side","mode","price","lots"))
    if (not isinstance(symbol,str) or symbol not in instruments or side not in {"buy","sell"} or mode not in {"auto","open","close"}
            or type(lots) is not int or lots not in {1,2} or type(price) not in {int,float}
            or not isfinite(price) or price <= 0 or not valid_tick(symbol,price)):
        return jsonify(error="无效合约、方向、价位或手数"), 400
    try:
        with order_locks[symbol]:
            if not trader or not trader.online or not account_ready:
                return jsonify(error="SimNow 账户尚未同步"), 409
            acquired = monotonic()
            error = prepare_replace(symbol, side, price, payload, received)
            if error:
                return error
            timing = dict(queue_ms=round((acquired-received)*1000),
                          replace_ms=round((monotonic()-acquired)*1000))
            with trade_lock:
                track_changes()
                cached = ([], None) if mode == "open" else cached_positions(symbol, False, timing)
                if cached:
                    rows, version = cached
                    result = submit(payload, received, monotonic(), symbol, side, mode, price,
                                    lots, [r for r in rows if r["symbol"] == symbol], timing, version)
            if not cached:
                with lookup_lock:
                    urgent.set()
                    try:
                        rows, version = read_positions(timing=timing, symbol=symbol)
                    finally:
                        urgent.clear()
                with trade_lock:
                    result = submit(payload, received, monotonic(), symbol, side, mode, price,
                                    lots, [r for r in rows if r["symbol"] == symbol], timing, version)
            if not isinstance(result, PendingLimit):
                return result
            return finish_order(result)
    except (RuntimeError, TimeoutError, KeyError):
        account_ready = False
        return jsonify(error="柜台查仓失败，请核对持仓"), 503


def defer_background():
    global defer_until
    # Avoid starting another account query during an interactive request.
    # Bound the pause even if the order never receives a response.
    defer_until = monotonic() + 1.8


class PendingLimit(NamedTuple):
    ref: str
    ticket: tuple


def finish_order(pending):
    # Keep the symbol lock but allow other contracts and cancels to proceed.
    global account_ready
    try:
        rc = trader.finish_limit(pending.ticket)
    except (TimeoutError, RuntimeError):
        with trade_lock:
            account_ready = False
            invalidate_positions()
        return jsonify(error="送单状态未知，请核对委托，勿重复提交"), 503
    with trade_lock:
        track_changes()
        row = journal[pending.ref]
        row["local_ack_ms"] = round((monotonic()-row["_received"])*1000, 2)
        if rc:
            if row["status"] == "sent" and not row["fills"]:
                row.update(status="reject", error=rc)
                invalidate_positions(row["symbol"], funds_only=apply_report(row))
            return jsonify(error=f"本机交易接口拒绝委托（{rc}），请核对"), 503
        return jsonify(ref=pending.ref, action=row["action"], bucket=row["bucket"])


def submit(payload, received, checked, symbol, side, mode, price, lots, positions, timing, version):
    global account_ready
    try:
        if not trader or not trader.online or not account_ready:
            return jsonify(error="SimNow 账户尚未同步"), 409
        error = quote_error(symbol, price)
        if error:
            return error
        track_changes()
        if mode != "open" and any(r["symbol"] == symbol and r["status"] in {"sent","a"}
                                  for r in journal.values()):
            return jsonify(error="该合约上一笔尚未确认，请稍后重试"), 409
        if mode != "open" and version != position_version:
            return jsonify(error="持仓状态已变化，请重新点价"), 409
        if any(row["symbol"] == symbol and row["side"] == side and row["status"] not in {"0","2","4","5","reject"}
               for row in journal.values()):
            return jsonify(error="该合约有未结束委托，请核对账户委托"), 409
        action,bucket = action_for(side,mode,lots,positions)
        defer_background()
        invalidate_positions(symbol, funds_only=True)
        timing["query_at_send"] = active_query
        ref, ticket = trader.begin_limit(symbol,instruments[symbol],action,price,lots,bucket=bucket)
        journal[ref] = dict(ref=ref, symbol=symbol, action=action, bucket=bucket, price=price,
                            side=side, click_id=str(payload.get("click_id",""))[:80],
                            _reserved=0, _applied=0, _received=received, check_ms=round((checked-received)*1000), sent_ms=round((monotonic()-received)*1000),
                            lots=lots, status="sent", filled=0, remaining=lots, fills=[], mode=mode, **timing)
        if not apply_report(journal[ref]):
            invalidate_positions(symbol)
        return PendingLimit(ref, ticket)
    except ValueError as error:
        return jsonify(error=str(error) if "可平" in str(error) else "该合约暂无可用盘口"), 409
    except (RuntimeError, TimeoutError, KeyError):
        account_ready = False
        return jsonify(error="柜台请求失败或状态未知，请核对委托"), 503


@app.post("/api/cancel/<ref>")
def cancel_order(ref):
    received = monotonic()
    if request.host != "127.0.0.1:5353" or request.headers.get("Origin") != ORIGIN:
        return jsonify(error="来源无效"), 403
    payload = request.get_json(silent=True)
    with trade_lock:
        track_changes()
        row = journal.get(ref)
        if not trader or not trader.online or not row or row["status"] not in {"1","3"} or row.get("canceling"):
            return jsonify(error="委托已结束或暂不可撤"), 409
        try:
            defer_background()
            row["_query_at_cancel"] = active_query
            trader.cancel(row["symbol"], instruments[row["symbol"]], trader.front_id, trader.session_id, ref)
        except (RuntimeError, TimeoutError):
            return jsonify(error="撤单状态未知，请检查委托"), 503
        row["canceling"] = True
        row["_cancel"] = (received, str(payload.get("click_id",""))[:80] if isinstance(payload,dict) else "")
        return jsonify(ref=ref)


def connect_account(password=None):
    """Keep initial login off the HTTP thread. Never discard unresolved orders."""
    global trader, connection_phase, account_ready
    while True:
        candidate = None
        try:
            cfg = json.loads((LOCAL/"simnow.json").read_text(encoding="utf-8-sig"))
            candidate = NativeTrader(cfg, timed_events=True)
            candidate.login(password or password_for(cfg))
            candidate.confirm_settlement()
        except (Exception, SystemExit) as exc:
            connection_phase = "error"
            print("SimNow login unavailable:", type(exc).__name__, flush=True)
            if candidate:
                candidate.close()
            if isinstance(exc, (SystemExit, KeyError, ValueError, FileNotFoundError)) or (
                    isinstance(exc, RuntimeError) and str(exc).startswith("Native CTP error ") and str(exc).strip() != "Native CTP error"):
                return
            sleep(30 if silver_session(datetime.now(TZ)) else 60)
            continue
        trader = candidate
        connection_phase = "syncing"
        try:
            refresh_account()
        finally:
            account_ready = False
            connection_phase = "error"
        return


def main(password=None, open_browser=True):
    from strategies import engine
    engine.install(sys.modules[__name__])
    with make_server("127.0.0.1",5353,app,threaded=True) as http:
        try:
            Thread(target=quote_worker,daemon=True).start()
            Thread(target=connect_account,args=(password,),daemon=True).start()
            if open_browser:
                webbrowser.open(ORIGIN)
            print("Quant " + ORIGIN, flush=True)
            http.timeout = .4
            while not (HERE.parent / "runtime/stop").exists():
                http.handle_request()
        finally:
            if trader:
                trader.close()


if __name__ == "__main__":
    main(open_browser=False)
