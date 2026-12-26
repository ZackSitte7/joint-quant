"""Read-only, local contract browser. Run from the repository root."""
from __future__ import annotations

import asyncio
import os
import math
import reminder
import re
import sys
import threading
from collections import OrderedDict
from itertools import count
from queue import Empty, PriorityQueue
import time
from concurrent.futures import Future, CancelledError, TimeoutError as FutureTimeout
from functools import wraps
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

from flask import Flask, jsonify, request, send_from_directory, copy_current_request_context

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "backend"))
from core.contract_catalog import PRODUCTS, compact_query  # noqa: E402

from dotenv import load_dotenv  # noqa: E402

load_dotenv(ROOT / ".env")
load_dotenv(Path(__file__).resolve().parent / ".env")

HERE = Path(__file__).resolve().parent
app = Flask(__name__)
LOCK = threading.RLock()
_api = None
_contract_cache = {}
_catalog = None
_catalog_error = None
_init_progress = {"stage": "等待启动", "count": None, "total": None, "started": time.time()}
_activity = {}
_live_activity = {}
_owner = threading.local()
def stage(label):
    if getattr(_owner, "live", False):
        _live_activity.update(stage=label)
    else:
        _activity.update(stage=label)

class MarketWorker:
    """One SDK owner. Live alert checks precede queued display requests."""
    def __init__(self, live=False):
        self.live = live
        self.jobs = PriorityQueue()
        self.seq = count()
        threading.Thread(target=self.run, daemon=True, name="structure-tq").start()

    def submit(self, fn, *args, priority=1):
        future = Future()
        self.jobs.put((priority, next(self.seq), future, fn, args))
        return future

    def run(self):
        _owner.live = self.live
        activity = _live_activity if self.live else _activity
        last_pump = 0.0
        while True:
            # The scanner can keep this queue nonempty throughout a session.
            if time.monotonic() - last_pump >= 0.1:
                api = globals().get("_live_api" if self.live else "_api")
                if api is not None:
                    try:
                        api.wait_update(deadline=time.time() + 0.05)
                    except Exception as exc:
                        activity.update(stage=f"行情连接异常：{exc}")
                last_pump = time.monotonic()
            try:
                _, _, future, fn, args = self.jobs.get(timeout=0.1)
            except Empty:
                api = globals().get("_live_api" if self.live else "_api")
                if api is not None:
                    try:
                        api.wait_update(deadline=time.time() + 0.05)
                    except Exception as exc:
                        activity.update(stage=f"行情连接异常：{exc}")
                continue
            if future.set_running_or_notify_cancel():
                try:
                    activity.update(stage="处理行情任务", start=time.time())
                    future.set_result(fn(*args))
                except Exception as exc:
                    future.set_exception(exc)
                finally:
                    activity.clear()


_worker = MarketWorker()
_live_worker = MarketWorker(live=True)
_live_lock = threading.RLock()
_live_serials = {}
_live_quotes = {}
_live_api = None
_snapshots = OrderedDict()
_snapshot_lock = threading.Lock()
_serial_cache = {}
_tick_cache = {}
_quote_cache = {}
SHANGHAI = ZoneInfo("Asia/Shanghai")
PERIODS = {60: "1m", 120: "2m", 180: "3m", 300: "5m", 600: "10m", 900: "15m", 1800: "30m", 3600: "1h", 14400: "4h", 86400: "1d"}


def tq():
    global _api, _live_api
    live = getattr(_owner, "live", False)
    api = _live_api if live else _api
    if api is None:
        from tqsdk import TqApi, TqAuth
        user, password = os.getenv("TQSDK_USERNAME"), os.getenv("TQSDK_PASSWORD")
        if not user or not password:
            raise RuntimeError("TqSdk 账号未配置")
        stage("连接实时行情" if live else "连接历史行情")
        api = TqApi(auth=TqAuth(user, password), disable_print=True)
        if live:
            _live_api = api
        else:
            _api = api
    return api


def _warm_tq():
    global _catalog, _catalog_error
    try:
        _catalog_error = None
        _init_progress.update(stage="连接天勤", count=None, total=None, started=time.time())
        api = tq()
        _init_progress.update(stage="读取期货合约", count=None, total=None)
        futures = list(api.query_quotes(ins_class="FUTURE", expired=False))
        _init_progress.update(stage="读取期权合约", count=len(futures), total=None)
        options = list(api.query_quotes(ins_class="OPTION", expired=False))
        _init_progress.update(stage="整理合约目录", count=0, total=len(futures) + len(options))
        grouped = {}
        for symbol in futures:
            _init_progress["count"] += 1
            exchange, instrument = symbol.split(".", 1)
            match = re.fullmatch(r"([A-Za-z]+)\d{3,4}", instrument)
            if match:
                grouped.setdefault((exchange, match.group(1).lower()), [[], []])[0].append(symbol)
        for symbol in options:
            _init_progress["count"] += 1
            exchange = symbol.split(".", 1)[0]
            parts = option_parts(symbol)
            if parts:
                match = re.match(r"([A-Za-z]+)", parts[0])
                grouped.setdefault((exchange, match.group(1).lower()), [[], []])[1].append(symbol)
        _catalog = grouped
        _catalog_error = None
        _init_progress.update(stage="就绪")
    except Exception as exc:
        _catalog_error = str(exc)
        _init_progress.update(stage="初始化失败")


_inflight = {}
_inflight_lock = threading.Lock()

def initialize_market():
    delay = 3
    while _catalog is None:
        _worker.submit(_warm_tq, priority=0).result()
        if _catalog is None:
            time.sleep(delay)
            delay = min(30, delay * 2)

def on_tq_worker(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        if _catalog is None and _api is None:
            return jsonify(ok=False, error=_catalog_error or _init_progress["stage"]), 503
        task = copy_current_request_context(lambda: fn(*args, **kwargs))
        key = tuple(sorted(request.args.items(multi=True))) if fn.__name__ == "bars" else None
        preview = key is not None and request.args.get("preview") == "1"
        updating = key is not None and request.args.get("since", type=float, default=0) > 0
        # Keep chart quotes and history on the same SDK session. The scanner
        # session is an independent fallback for explicit freshness probes.
        live = key is not None and request.args.get("alternate") == "1"
        worker = _live_worker if live else _worker
        if key is not None and not live:
            with _snapshot_lock:
                cached = _snapshots.get(key)
            if cached and time.monotonic()-cached[0]<1:
                body, status, content_type = cached[1]
                return app.response_class(body, status=status, content_type=content_type)
        with _inflight_lock:
            future = _inflight.get(key)
            if future is None:
                if key is None:
                    future = _worker.submit(task)
                else:
                    def shared():
                        try:
                            response = app.make_response(task())
                            payload = response.get_data(), response.status_code, response.content_type
                            if not live and response.status_code == 200 and not (preview or updating):
                                with _snapshot_lock:
                                    _snapshots[key] = time.monotonic(), payload
                                    _snapshots.move_to_end(key)
                                    if len(_snapshots)>32:
                                        _snapshots.popitem(last=False)
                            return payload
                        finally:
                            with _inflight_lock:
                                _inflight.pop(key, None)
                    # Incremental draws go first, then initial chart loads, then lookups.
                    incremental = updating or request.args.get("after", type=float, default=0) > 0
                    priority = 0.25 if incremental else 0.5
                    future = worker.submit(shared, priority=priority)
                    _inflight[key] = future
        try:
            result = future.result(timeout=30)
            if key is None:
                return result
            body, status, content_type = result
            return app.response_class(body, status=status, content_type=content_type)
        except (FutureTimeout, CancelledError):
            with _inflight_lock:
                if future.cancel() and key is not None and _inflight.get(key) is future:
                    _inflight.pop(key)
            return jsonify(ok=False, error="天勤行情请求超时，请稍后重试"), 503
    return wrapper


def product(query):
    key = compact_query(query)
    if not key:
        raise ValueError("请输入品种名称或代码")
    found = [(exchange, code, names) for exchange, products in PRODUCTS.items()
             for code, names in products.items()
             if key == code.lower() or any(key == compact_query(name) for name in names)]
    if len(found) != 1:
        raise ValueError("品种不唯一或未收录，请输入完整品种名或代码")
    return found[0]


def safe_symbol(symbol):
    if not re.fullmatch(r"[A-Z]+\.[A-Za-z0-9-]+", symbol):
        raise ValueError("合约代码无效")
    return symbol


def option_parts(symbol):
    instrument = symbol.split(".", 1)[1]
    match = re.match(r"([A-Za-z]+)(\d{3,4})-?([CPcp])-?(\d+)", instrument)
    if not match:
        return None
    return (match.group(1) + match.group(2), match.group(3).upper(),
            int(match.group(4)))


def visible_contracts(rows, futures, quotes):
    prices = {}
    volumes = {}
    for future, quote in zip(futures, quotes):
        price = float(quote.last_price)
        if math.isfinite(price) and price > 0:
            prices[future] = price
        volume = float(quote.volume)
        volumes[future] = int(volume) if math.isfinite(volume) and volume >= 0 else None
    visible = []
    missing = 0
    for row in rows:
        if row["kind"] == "future":
            visible.append({**row, "price": prices.get(row["symbol"]), "volume": volumes.get(row["symbol"]),
                            "quote_time": str(next((q.datetime for f, q in zip(futures, quotes) if f == row["symbol"]), "") or "")})
            continue
        parts = option_parts(row["symbol"])
        if not parts:
            continue
        contract, side, strike = parts
        underlying = row["symbol"].split(".", 1)[0] + "." + contract
        price = prices.get(underlying)
        if price is None:
            missing += 1
        visible.append({**row, "option_type": side, "strike": strike,
                        "underlying": underlying, "underlying_price": price})
    def order(row):
        parts = option_parts(row["symbol"])
        if parts:
            contract, side, strike = parts
            month = re.search(r"\d{3,4}", contract).group()
            return (1 if side == "C" else 2, month,
                    strike if side == "C" else -strike)
        month = re.search(r"\d{3,4}", row["symbol"])
        return (0, month.group() if month else "", 0)
    visible.sort(key=order)
    return visible, missing


@app.get("/")
def index():
    return send_from_directory(HERE, "index.html")


@app.get("/indicator/<name>")
def indicator_script(name):
    if name not in {"support_tests.js", "dynamic_levels.js", "lux_levels.js", "workspace.js", "workspace.css", "derived_series.js"}:
        return "Not found", 404
    return send_from_directory(HERE, name)


@app.route("/api/reminders", methods=["GET", "POST", "DELETE"])
def reminders():
    with reminder.LOCK:
        if request.method != "GET":
            if request.headers.get("Origin") not in (None, request.host_url.rstrip("/")):
                return jsonify(error="来源无效"), 403
            data = request.get_json()
            try:
                key = data["id"]
                if not isinstance(key, str) or len(key) > 250:
                    raise ValueError("编号无效")
                if request.method == "DELETE":
                    reminder.rules.pop(key, None)
                else:
                    derived = reminder.derived_definition(data["symbol"])
                    if derived:
                        if data.get("closePeriod", 0) not in (0, *PERIODS):
                            raise ValueError("收盘周期无效")
                        if data["mode"] != "touch":
                            raise ValueError("组合图仅支持触碰提醒")
                    else:
                        safe_symbol(data["symbol"])
                        if data["mode"] not in ("near", "fast") or not 0 < data["pct"] <= 10:
                            raise ValueError("提醒参数无效")
                    for point in [data["a"], data.get("b")]:
                        if point and not all(math.isfinite(point[k]) for k in ("ts","price")):
                            raise ValueError("坐标无效")
                    if data.get("b") and data["a"]["ts"] == data["b"]["ts"]:
                        raise ValueError("两点时间相同")
                    if not isinstance(data["page"], str) or not isinstance(data["panel"], int):
                        raise ValueError("图表无效")
                    reminder.rules[key] = data
                reminder.states.pop(key, None)
                reminder.persist()
            except (ValueError, TypeError, KeyError) as exc:
                return jsonify(error=str(exc)), 400
        return jsonify(rules=list(reminder.rules.values()), events=list(reminder.events), error=reminder.issue)


@app.get("/api/status")
def status():
    return jsonify(activity=dict(_activity or _live_activity), live_activity=dict(_live_activity), queued=_worker.jobs.qsize()+_live_worker.jobs.qsize(), ready=_catalog is not None, error=_catalog_error, progress=dict(_init_progress), elapsed_seconds=round(time.time()-_init_progress["started"]))


@app.get("/api/product-names")
def product_names():
    return jsonify({exchange: {code.lower(): names[0] for code, names in products.items()}
                    for exchange, products in PRODUCTS.items()})


@app.get("/api/main-contracts")
@on_tq_worker
def main_contracts():
    try:
        symbols = tq().query_cont_quotes()
        items = []
        for symbol in symbols:
            exchange, instrument = symbol.split(".", 1)
            match = re.fullmatch(r"([A-Za-z]+)\d{3,4}", instrument)
            if not match:
                continue
            code = match.group(1)
            entry = next(((key, names) for key, names in PRODUCTS.get(exchange, {}).items()
                          if key.lower() == code.lower()), None)
            if entry:
                items.append({"symbol": symbol, "exchange": exchange,
                              "code": entry[0], "name": entry[1][0]})
        if items:
            api = tq()
            quotes = api.get_quote_list([item["symbol"] for item in items])
            api.wait_update(deadline=time.time() + 0.05)
            for item, quote in zip(items, quotes):
                try:
                    last, previous = float(quote.last_price), float(quote.pre_settlement)
                    item["change"] = (last / previous - 1) * 100 if math.isfinite(last) and math.isfinite(previous) and previous > 0 else None
                except (TypeError, ValueError):
                    item["change"] = None
                item["quote_time"] = str(quote.datetime or "")
        return jsonify(ok=True, contracts=items)
    except Exception as exc:
        return jsonify(ok=False, error=str(exc)), 503


@app.get("/api/contract-specs")
@on_tq_worker
def contract_specs():
    try:
        symbols = request.args.getlist("symbol")
        if len(symbols) > 100:
            raise ValueError("合约数量过多")
        symbols = [safe_symbol(symbol) for symbol in symbols]
        api = tq()
        async def subscribe():
            return api.get_quote_list(symbols)
        task = api.create_task(subscribe())
        deadline = time.time() + 1
        while not task.done() and time.time() < deadline:
            api.wait_update(deadline=deadline)
        if not task.done():
            task.cancel()
            return jsonify(ok=False, error="合约参数加载中"), 503
        quotes = task.result()
        api.wait_update(deadline=time.time() + 0.2)
        specs = {}
        for symbol, quote in zip(symbols, quotes):
            tick, multiplier = float(quote.price_tick), float(quote.volume_multiple)
            if math.isfinite(tick) and tick > 0 and math.isfinite(multiplier) and multiplier > 0:
                specs[symbol] = {"price_tick": tick, "volume_multiple": multiplier,
                                 "tick_value": tick * multiplier}
        return jsonify(ok=True, specs=specs)
    except Exception as exc:
        return jsonify(ok=False, error=str(exc)), 400


_expired_catalogs = {}


def expired_contracts(exchange, kind):
    key = exchange, kind
    cached = _expired_catalogs.get(key)
    if cached and time.monotonic() - cached[0] < 300:
        symbols = cached[1]
    else:
        result = Future()

        async def lookup(api):
            try:
                request = api.query_quotes(ins_class=kind, exchange_id=exchange, expired=True)
                matches = await asyncio.wait_for(request, timeout=10)
                result.set_result({symbol.lower(): symbol for symbol in matches})
            except Exception as exc:
                result.set_exception(exc)

        def start():
            api = tq()
            api.create_task(lookup(api))

        job = _worker.submit(start)
        try:
            job.result(timeout=5)
            symbols = result.result(timeout=11)
        except (FutureTimeout, CancelledError, asyncio.TimeoutError):
            job.cancel()
            raise TimeoutError("到期合约目录查询超时，请稍后重试") from None
        _expired_catalogs[key] = time.monotonic(), symbols
    return symbols


@app.get("/api/contracts")
def contracts():
    try:
        query = request.args.get("q", "").strip()
        match = re.fullmatch(
            r"(?:(?P<exchange>[A-Za-z]+)\.)?(?P<code>[A-Za-z]+)(?P<month>\d{3,4})"
            r"(?:-?(?P<side>[CPcp])-?(?P<strike>\d+))?", query)
        exchange, code, names = product(match.group("code") if match else query)
        if match and match.group("exchange") and match.group("exchange").upper() != exchange:
            raise ValueError("合约代码与交易所不匹配")
        if _catalog is None:
            return jsonify(ok=False, initializing=not bool(_catalog_error),
                           error=_catalog_error or f"天勤初始化：{_init_progress['stage']}，请稍候"), 503
        futures, options = _catalog.get((exchange, code.lower()), ([], []))
        if request.args.get("batch_otm") == "1":
            prefix = f"{exchange}.{code}".lower()
            future_pattern = re.compile(re.escape(prefix) + r"\d{3,4}$")
            exact = prefix + match.group("month") if match else None
            months = {symbol.lower(): {"symbol": symbol, "expired": False}
                      for symbol in futures}
            for key, symbol in expired_contracts(exchange, "FUTURE").items():
                if future_pattern.fullmatch(key):
                    months.setdefault(key, {"symbol": symbol, "expired": True})
            if exact:
                months = {key: row for key, row in months.items() if key == exact}
            rows = []
            option_symbols = dict(expired_contracts(exchange, "OPTION"))
            active_options = {symbol.lower(): symbol for symbol in options}
            option_symbols.update(active_options)
            for key, symbol in option_symbols.items():
                if not key.startswith(prefix) or not (parts := option_parts(symbol)):
                    continue
                underlying = f"{exchange}.{parts[0]}".lower()
                if underlying in months:
                    rows.append({"symbol": symbol, "underlying": months[underlying]["symbol"],
                                 "option_type": parts[1], "strike": parts[2],
                                 "expired": key not in active_options})
            return jsonify(ok=True, months=sorted(months.values(), key=lambda row: (
                row["expired"], row["symbol"])), options=rows)

        requested_symbol = None
        matched_contract = None
        historical_options = []
        if match:
            base = f"{exchange}.{code}{match.group('month')}"
            side = match.group("side")
            candidates = [base]
            if side:
                side, strike = side.upper(), match.group("strike")
                candidates = [f"{base}{side}{strike}", f"{base}-{side}-{strike}"]
            active = options if side else futures
            requested_symbol = next((symbol for symbol in active
                                     if symbol.lower() in {item.lower() for item in candidates}), None)
            expired = False
            if requested_symbol is None:
                expired_symbols = expired_contracts(exchange, "OPTION" if side else "FUTURE")
                requested_symbol = next((expired_symbols[item.lower()] for item in candidates
                                         if item.lower() in expired_symbols), None)
                if requested_symbol is None:
                    raise ValueError("未找到该合约，请检查完整合约代码")
                expired = True
            if expired or side:
                row = {"symbol": requested_symbol, "name": requested_symbol.split(".", 1)[1],
                       "kind": "option" if side else "future", "expired": expired}
                matched_contract = visible_contracts([row], [], [])[0][0]
            if not side:
                expired_options = expired_contracts(exchange, "OPTION")
                historical_rows = [{"symbol": symbol, "name": symbol.split(".", 1)[1],
                                    "kind": "option", "expired": True}
                                   for symbol in expired_options.values()
                                   if (parts := option_parts(symbol)) and
                                   f"{exchange}.{parts[0]}".lower() == base.lower()]
                historical_options, _ = visible_contracts(historical_rows, [], [])
        future_set = {symbol.lower() for symbol in futures}
        option_symbols = {symbol for symbol in options
                          if (parts := option_parts(symbol)) and
                          f"{exchange}.{parts[0]}".lower() in future_set}
        rows = [{"symbol": symbol, "name": symbol.split(".", 1)[1],
                 "kind": "option" if symbol in option_symbols else "future",
                 "expiry": 0, "underlying": ""}
                for symbol in sorted(set(futures) | option_symbols)]
        _contract_cache[(exchange, code.lower())] = (time.time(), rows, futures, [])
        visible, missing = visible_contracts(rows, [], [])
        return jsonify(ok=True, product=names[0], contracts=visible, unpriced_options=missing,
                       requested_symbol=requested_symbol, matched_contract=matched_contract,
                       historical_options=historical_options)
    except Exception as exc:
        return jsonify(ok=False, error=str(exc)), 400


def read_daily_volumes(symbols, frames):
    """Check availability on the SDK thread without waiting for market data."""
    api = tq()
    if not frames:
        async def subscribe():
            return {symbol: api.get_kline_serial(symbol, 86400, data_length=2)
                    for symbol in symbols}
        return api.create_task(subscribe()), {}, False
    if not frames.done():
        return frames, {}, False
    values = {}
    ready = True
    for symbol, frame in frames.result().items():
        if not api.is_serial_ready(frame):
            ready = False
            continue
        bar = frame.iloc[-1]
        if bar.datetime > 0 and math.isfinite(bar.volume):
            values[symbol] = dict(volume=int(bar.volume),
                                  volumeDay=datetime.fromtimestamp(bar.datetime/1e9, SHANGHAI).strftime("%Y/%m/%d"))
    return frames, values, ready


@app.get("/api/option-quotes")
def option_quotes():
    response = app.make_response(load_option_quotes())
    if response.status_code != 200 or request.args.get("rank") != "1":
        return response
    result = response.get_json()["quotes"]
    missing = [symbol for symbol, row in result.items() if row["volume"] is None]
    if not missing:
        return response

    frames = None
    deadline = time.monotonic() + 7
    while (remaining := deadline - time.monotonic()) > 0:
        future = _worker.submit(read_daily_volumes, missing, frames)
        try:
            frames, values, ready = future.result(timeout=remaining)
        except FutureTimeout:
            future.cancel()
            break
        except Exception as exc:
            return jsonify(ok=False, error=str(exc)), 400
        for symbol, value in values.items():
            result[symbol].update(value)
        if ready:
            break
        time.sleep(min(0.2, max(0, deadline - time.monotonic())))
    return jsonify(ok=True, quotes=result)


@on_tq_worker
def load_option_quotes():
    try:
        underlying = safe_symbol(request.args.get("underlying", ""))
        exchange, instrument = underlying.split(".", 1)
        match = re.fullmatch(r"([A-Za-z]+)(\d{3,4})", instrument)
        if not match:
            raise ValueError("期货合约代码无效")
        cached = _contract_cache.get((exchange, match.group(1).lower()))
        if not cached:
            raise ValueError("请先搜索品种")
        strikes = {int(v) for v in request.args.getlist("strike")}
        nearby = request.args.get("nearby") == "1"
        symbols = list(cached[2]) + [row["symbol"] for row in cached[1] if row["kind"] == "option"
                                  and option_parts(row["symbol"])[0].lower() == instrument.lower()
                                  and (not nearby or option_parts(row["symbol"])[2] in strikes)]
        with LOCK:
            api = tq()
            quotes = api.get_quote_list(symbols) if symbols else []
            result = {}
            for symbol, quote in zip(symbols, quotes):
                price = float(quote.last_price)
                volume = float(quote.volume)
                result[symbol] = {"price": price if math.isfinite(price) else None,
                                  "volume": int(volume) if math.isfinite(volume) and volume >= 0 else None,
                                  "datetime": str(quote.datetime or "")}
        return jsonify(ok=True, quotes=result)
    except Exception as exc:
        return jsonify(ok=False, error=str(exc)), 400


@app.get("/api/contract-expiry")
@app.get("/api/option-expiry")
@on_tq_worker
def contract_expiry():
    try:
        symbol = safe_symbol(request.args.get("symbol", ""))
        parts = option_parts(symbol)
        underlying = symbol.split(".", 1)[0] + "." + parts[0] if parts else symbol
        symbols = [symbol, underlying] if parts else [symbol]
        rows = tq().query_symbol_info(symbols)
        expiry = None
        expired = False
        delivery_year = None
        for row in rows.itertuples():
            instrument = row.instrument_id.lower()
            if instrument == symbol.lower():
                for key in ("expire_datetime", "last_exercise_datetime"):
                    stamp = float(getattr(row, key, 0))
                    if math.isfinite(stamp) and stamp > 0:
                        expiry = datetime.fromtimestamp(stamp, SHANGHAI).date().isoformat()
                        expired = stamp <= time.time()
                        break
            if instrument == underlying.lower():
                year = float(getattr(row, "delivery_year", 0))
                if math.isfinite(year) and year > 0:
                    delivery_year = int(year)
        return jsonify(ok=True, expiry=expiry, expired=expired, delivery_year=delivery_year)
    except Exception as exc:
        return jsonify(ok=False, error=str(exc)), 400


@app.get("/api/chart-subscriptions")
@on_tq_worker
def chart_subscriptions():
    """Register a screen of short series together, without waiting for history."""
    try:
        period = int(request.args.get("period", 0))
        symbols = list(dict.fromkeys(request.args.getlist("symbol")))
        if period not in PERIODS or not 1 <= len(symbols) <= 40:
            raise ValueError("订阅数量或周期无效")
        symbols = [safe_symbol(symbol) for symbol in symbols]
        api = tq()

        async def register():
            missing = [symbol for symbol in symbols if symbol not in _quote_cache]
            if missing:
                _quote_cache.update(zip(missing, api.get_quote_list(missing)))
            for symbol in symbols:
                key = (symbol, period, 16)
                if key not in _serial_cache:
                    _serial_cache[key] = api.get_kline_serial(symbol, period, data_length=16)

        task = api.create_task(register())
        deadline = time.time() + 1
        while not task.done() and time.time() < deadline:
            api.wait_update(deadline=min(deadline, time.time() + 0.02))
        if task.done():
            task.result()
        return jsonify(ok=True)
    except Exception as exc:
        return jsonify(ok=False, error=str(exc)), 400


@app.get("/api/bars")
def bars_endpoint():
    short = request.args.get('preview') == '1' or request.args.get('since', type=float, default=0) > 0
    deadline = time.monotonic() + (15 if short else 25)
    while True:
        response = app.make_response(bars())
        if response.status_code != 503 or not response.get_json().get("loading"):
            return response
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return response
        # Keep the SDK thread free to register and advance other subscriptions.
        time.sleep(min(0.2, remaining))


@on_tq_worker
def bars():
    try:
        symbol = safe_symbol(request.args.get("symbol", ""))
        period = int(request.args.get("period", 60))
        if period != 0 and period not in PERIODS:
            raise ValueError("不支持的周期")
        now = int(time.time())
        days = min(365, max(1/24, float(request.args.get("days", 3))))
        start_date = request.args.get("from")
        end_date = request.args.get("to")
        date_range = None
        if start_date or end_date:
            if not start_date or not end_date:
                raise ValueError("请同时输入起始和结束日期")
            start = datetime.strptime(start_date, "%Y-%m-%d").replace(tzinfo=SHANGHAI)
            end = datetime.strptime(end_date, "%Y-%m-%d").replace(tzinfo=SHANGHAI) + timedelta(days=1)
            if end <= start:
                raise ValueError("结束日期不能早于起始日期")
            date_range = start, end
        alternate = getattr(_owner, "live", False)
        incremental = period > 0 and not date_range and (
            request.args.get("preview") == "1" or request.args.get("since", type=float, default=0) > 0)
        serials = _live_serials if alternate else _serial_cache
        quotes = _live_quotes if alternate else _quote_cache
        with (_live_lock if alternate else LOCK):
            api = tq()
            length = min(10000, math.ceil(days*86400/period)+1) if period else 10000
            if date_range:
                length = 10000
            label = f"{symbol} · {PERIODS.get(period, 'Tick')} · "
            stage(label+"读取历史")
            # "after" slices the original subscription without switching SDK sessions.
            since = float(request.args.get("after", request.args.get("since", 0)))
            full_length = length
            if incremental:
                length = min(16, full_length)
            def subscribe(size):
                cache = _tick_cache if period == 0 else serials
                cache_key = symbol if period == 0 else (symbol, period, size)
                if cache_key not in cache:
                    async def register():
                        return (api.get_tick_serial(symbol, data_length=10000) if period == 0
                                else api.get_kline_serial(symbol, period, data_length=size))
                    task = api.create_task(register())
                    deadline = time.time() + 1
                    while not task.done() and time.time() < deadline:
                        api.wait_update(deadline=min(deadline, time.time() + 0.02))
                    if not task.done():
                        task.cancel()
                        raise TimeoutError("历史订阅等待中")
                    cache[cache_key] = task.result()
                return cache[cache_key]

            def loading():
                return jsonify(ok=False, loading=True, error="正在接收历史数据，稍后自动刷新"), 503

            serial = subscribe(length)
            if not api.is_serial_ready(serial):
                # A chart subscription can stay unready after session rollover.
                # Use a distinct SDK request key on retry, keeping both bounded.
                if incremental and request.args.get("retry") == "1":
                    serial = subscribe(length + 1)
                if not api.is_serial_ready(serial):
                    return loading()
            if since and incremental and length < full_length:
                times = serial.loc[serial.datetime > 0, "datetime"]
                if len(times) == length and times.iloc[0] > since * 1_000_000_000:
                    serial = subscribe(full_length)
                    if not api.is_serial_ready(serial):
                        return loading()
            stage(label+"读取报价")
            quote = quotes.get(symbol)
            if quote is None:
                async def register_quote():
                    quotes[symbol] = api.get_quote_list([symbol])[0]
                api.create_task(register_quote())
                api.wait_update(deadline=time.time())
                quote = quotes.get(symbol)
            # The worker pumps all subscriptions even while requests are queued.
            stage(label+"整理数据")
            if since and period:
                serial = serial[serial["datetime"] >= int(since * 1_000_000_000)]
            history_note = ""
            if date_range:
                start, end = date_range
                start_ns, end_ns = int(start.timestamp()) * 10**9, int(end.timestamp()) * 10**9
                times = serial.loc[serial.datetime > 0, "datetime"]
                if len(times) >= full_length and times.iloc[0] > start_ns:
                    try:
                        serial = (api.get_kline_data_series(symbol, period, start, end)
                                  if period else api.get_tick_data_series(symbol, start, end))
                    except Exception:
                        history_note = "当前行情权限或数据源无法补齐更早记录，仅显示区间内可用数据"
                serial = serial[(serial["datetime"] >= start_ns) & (serial["datetime"] < end_ns)]
            if period == 0:
                live = []
                previous = None
                for row in serial.itertuples():
                    if row.datetime <= 0 or not math.isfinite(float(row.last_price)):
                        continue
                    cumulative = float(row.volume)
                    volume = max(0, cumulative - previous) if previous is not None and math.isfinite(cumulative) and cumulative >= previous else 0
                    previous = cumulative if math.isfinite(cumulative) else None
                    price = float(row.last_price)
                    live.append({"ts": int(row.datetime) / 1_000_000_000, "open": price,
                                 "high": price, "low": price, "close": price,
                                 "volume": volume, "source": "TQ"})
            else:
                live = [{"ts": int(row.datetime) / 1_000_000_000,
                         "open": float(row.open), "high": float(row.high),
                         "low": float(row.low), "close": float(row.close),
                         "volume": float(row.volume), "source": "TQ"}
                        for row in serial.itertuples() if row.datetime > 0 and row.close == row.close]
            last_price = float(quote.last_price) if quote is not None else math.nan
            tick = float(quote.price_tick) if quote is not None else math.nan
            expired = bool(quote.expired) if quote is not None else False
            quote_data = {"expired": expired, "price_tick": tick if math.isfinite(tick) and tick > 0 else None,
                          "last_price": last_price if math.isfinite(last_price) else None,
                          "datetime": str(quote.datetime or "") if quote is not None else ""}
        if expired and live:
            cutoff = live[-1]["ts"] - days * 86400
        else:
            cutoff = int((datetime.now(SHANGHAI) - timedelta(days=days)).timestamp())
        selected = live if date_range else [bar for bar in live if bar["ts"] >= cutoff]
        return jsonify(ok=True, bars=selected,
                       history_status=f"天勤近期 {'Tick 快照' if period == 0 else 'K 线'} {len(live)} 条", tq_count=len(live), quote=quote_data,
                       data_note=history_note or ("所选日期内没有可用行情" if date_range and not live else
                                  "该合约近期没有成交 K 线；可换更活跃的合约或更长周期" if not live else ""), updated_at=now)
    except Exception as exc:
        return jsonify(ok=False, error=str(exc)), 400


if __name__ == "__main__":
    # 5351 与软件工作台复用趋势服务，但保留网页自己的画线提醒与浏览器布局。
    _standalone_trend = True
    sys.modules['structure_workspace'] = sys.modules[__name__]
    sys.path.insert(0, str(ROOT / 'backend' / 'analysis'))
    import workspace_server as trend_workspace
    if os.getenv("QUANT_OFFLINE") != "1":
        threading.Thread(target=initialize_market, daemon=True).start()
        threading.Thread(target=reminder.monitor, args=(_worker, tq), daemon=True).start()
        threading.Thread(target=trend_workspace.scan_trends, daemon=True).start()
    from werkzeug.serving import make_server
    with make_server("127.0.0.1", 5351, app, threaded=True) as http:
        http.timeout = .4
        while not (Path(__file__).resolve().parents[2] / "runtime/stop").exists():
            http.handle_request()
