"""Large Order：中国期货大挂单 / 大成交提醒，本机 http://127.0.0.1:5340 。

独立 TqSdk 连接，按品种订阅，数据只放内存；不下单，不改 5011 采集服务，不写期货库。
运行：python server.py
"""
from __future__ import annotations

import os
import sys
from pathlib import Path

from flask import Flask, jsonify, request, send_from_directory

sys.path.insert(0, str(Path(__file__).resolve().parent))
from engine import LiveEngine, catalog  # noqa: E402

STATIC = Path(__file__).resolve().parent / "static"
HOST = os.environ.get("LARGE_ORDER_HOST", "127.0.0.1")
PORT = int(os.environ.get("LARGE_ORDER_PORT", "5340"))

app = Flask(__name__, static_folder=None)
engine = LiveEngine(start_paused=True)


@app.get("/")
def index():
    return send_from_directory(STATIC, "index.html")


@app.get("/<path:name>")
def static_file(name: str):
    return send_from_directory(STATIC, name)


@app.get("/api/directory")
def directory():
    from market_directory import lookup
    return jsonify(lookup(request.args.get("q", ""), request.args.get("code", "")))


@app.get("/api/catalog")
def api_catalog():
    return jsonify(catalog())


@app.get("/api/snapshot")
def api_snapshot():
    after = request.args.get("after", default=0, type=int)
    symbols = [s for s in (request.args.get("symbols") or "").split(",") if s]
    return jsonify(engine.snapshot(after, symbols, lite=request.args.get("lite") == "1"))


@app.post("/api/monitor-pause")
def api_monitor_pause():
    body = request.get_json(force=True) or {}
    if not isinstance(body.get("paused"), bool):
        return jsonify({"ok": False, "error": "paused 必须为布尔值"}), 400
    result = engine.request("pause", paused=body["paused"])
    return jsonify(result), 200 if result.get("ok") else 400


@app.post("/api/window-quotes")
def api_window_quotes():
    data = request.get_json(force=True) or {}
    symbols = data.get("symbols") or []
    if not isinstance(symbols, list):
        return jsonify({"ok": False, "error": "symbols must be a list"}), 400
    return jsonify(engine.window_quotes(symbols))


@app.get("/api/options")
def api_options():
    """核对期权挑选：各品种最近一次挑选时看涨 / 看跌按日成交的前 10 名。"""
    return jsonify(engine.option_ranks())


@app.post("/api/clientlog")
def api_clientlog():
    """临时排查用：页面上报提醒弹出结果，追加到 data/client_log.jsonl。"""
    import json
    import time
    row = request.get_json(force=True) or {}
    row["server_time"] = time.strftime("%H:%M:%S")
    path = Path(__file__).resolve().parent / "data" / "client_log.jsonl"
    path.parent.mkdir(exist_ok=True)
    with path.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(row, ensure_ascii=False) + "\n")
    return jsonify({"ok": True})


@app.post("/api/products")
def api_products():
    body = request.get_json(force=True) or {}
    code, exchange = str(body.get("code") or ""), str(body.get("exchange") or "")
    # symbol（如 "SHFE.fu2701" 或 "fu2701"）：只开 / 关这一个合约，不开整个品种
    symbol = str(body.get("symbol") or "").strip() or None
    if body.get("enabled", True):
        result = engine.request("enable", exchange=exchange, code=code, symbols=[symbol] if symbol else None)
    else:
        result = engine.request("disable", code=code, symbol=symbol)
    return jsonify(result), (200 if result.get("ok") else 400)


@app.post("/api/monitor-update")
def monitor_update():
    rows = request.get_json()
    if not isinstance(rows, list) or any(not isinstance(r, dict) or not isinstance(r.get("code"), str)
            or not isinstance(r.get("enabled"), bool) or not isinstance(r.get("exchange"), str)
            or not isinstance(r.get("symbol", ""), str) for r in rows):
        return jsonify({"error": "无效监控名单"}), 400
    results = {}
    groups = {}
    for row in rows:
        symbol = row.get("symbol")
        if row["enabled"] and symbol:
            groups.setdefault((row["exchange"], row["code"]), []).append(symbol)
            continue
        result = engine.request("enable", code=row["code"], exchange=row["exchange"], symbols=None) if row["enabled"] else engine.request("disable", code=row["code"], symbol=symbol)
        results[symbol or row["code"]] = result
    for (exchange, code), symbols in groups.items():
        result = engine.request("enable", code=code, exchange=exchange, symbols=symbols)
        for symbol in symbols:
            results[symbol] = result
    return jsonify({"results": results})


@app.get("/api/sweep")
def api_sweep_get():
    with engine._lock:
        return jsonify(engine.sweep_view())


@app.post("/api/sweep")
def api_sweep():
    """全市场大单：{"enabled": true} 开关，{"lots": 1000} 全局门槛，{"code": "rb", "lots": 15000 / 0 / null} 品种单独门槛，
    {"code": "rb", "silent": true / false} 不播报（还记录，不响不闪），{"vol_rule": true} 符合成交量，
    {"vol_ratio": 0.005} 比例，{"code": "rb", "vol": true / false / null} 品种单独开关。"""
    return jsonify({"ok": True, "sweep": engine.update_sweep(request.get_json(force=True) or {})})


@app.post("/api/muted")
def api_muted():
    """提醒条同步不提醒名单：{"muted": ["p:fu", "bu2701", ...]}。不提醒的合约 / 品种不订阅、不判断（全市场也一样）。"""
    body = request.get_json(force=True) or {}
    result = engine.request("muted", muted=list(body.get("muted") or []))
    return jsonify(result), (200 if result.get("ok") else 400)


@app.post("/api/record")
def api_record():
    """调试记录开关：{"on": true} 开始写 data/records/rec_*.jsonl，{"on": false} 停止；
    {"codes": ["rb", "fu"]} 只记录这些品种（[] = 全部），可单独发，也可与 on 一起发。"""
    body = request.get_json(force=True) or {}
    if "codes" in body:
        recording = engine.set_record_codes(body.get("codes") or [])
    if "on" in body:
        recording = engine.set_recording(bool(body.get("on")))
    elif "codes" not in body:
        recording = engine.recording_status()
    return jsonify({"ok": True, "recording": recording})


@app.post("/api/params")
def api_params():
    return jsonify({"ok": True, "params": engine.update_params(request.get_json(force=True) or {})})


def port_free(host: str, port: int) -> bool:
    import socket
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        # 与 Flask 一样允许复用地址：刚关掉的服务留下的 TIME_WAIT 连接不算占用，只有真的在监听才算
        # Windows 的 SO_REUSEADDR 允许抢占正在监听的端口，会误判为空闲，所以 Windows 上不设
        if os.name != "nt":
            probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            probe.bind((host, port))
        except OSError:
            return False
    return True


if __name__ == "__main__":
    # 先确认端口可用再登录 TqSdk，避免启动失败时白登录一次
    if not port_free(HOST, PORT):
        sys.exit(f"端口 {PORT} 已被占用，可能已有一个 Large Order 在运行。"
                 f"查看：lsof -nP -iTCP:{PORT} -sTCP:LISTEN")
    engine.start()
    print(f"Large Order: http://{HOST}:{PORT}")
    from werkzeug.serving import make_server
    with make_server("127.0.0.1", 5340, app, threaded=True) as http:
        http.timeout = .4
        while not (Path(__file__).resolve().parents[2] / "runtime/stop").exists():
            http.handle_request()

