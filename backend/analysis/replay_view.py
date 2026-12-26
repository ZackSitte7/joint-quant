"""大挂单回放查看页：本机 http://127.0.0.1:5348 ，只读录制文件（data/flow、data/records），不连行情、不改实盘 5340。

一个品种的所有合约排成一排同步播放（期货远月 → 近月，看涨期权行权价低 → 高，看跌期权高 → 低），
左侧列出按回放标签筛出的挂单，点一张从它出现前开始一直往后播。
运行：python replay_view.py
"""
from __future__ import annotations

import bisect
import os
import re
import sys
import threading
from pathlib import Path

from flask import Flask, jsonify, request, send_from_directory

sys.path.insert(0, str(Path(__file__).resolve().parent))
from replay_walls import DATA, label, load_flow, load_records, load_trades, tick_sizes  # noqa: E402

STATIC = Path(__file__).resolve().parent / "static"
PORT = int(os.environ.get("REPLAY_VIEW_PORT", "5348"))
app = Flask(__name__, static_folder=None)
_cache: dict = {}
_lock = threading.Lock()


def tags() -> list[str]:
    out = []
    for path in sorted((DATA / "flow").glob("flow_*.jsonl.gz")):
        tag = path.name[5:-9]
        if (DATA / "records" / f"rec_{tag}.jsonl").exists() and path.stat().st_size > 1_000_000:
            out.append(tag)
    return out


def column_order(symbols: list[str]) -> list[str]:
    """期货远月 → 近月；看涨期权行权价低 → 高；看跌期权行权价高 → 低。"""
    futures, calls, puts = [], [], []
    for s in symbols:
        m = re.match(r"^[a-z]+\d+([CP])(\d+(?:\.\d+)?)$", s.split(".")[1])
        if not m:
            futures.append(s)
        elif m.group(1) == "C":
            calls.append((float(m.group(2)), s))
        else:
            puts.append((float(m.group(2)), s))
    return sorted(futures, reverse=True) + [s for _, s in sorted(calls)] + [s for _, s in sorted(puts, reverse=True)]


SIDE = {"bid": "买", "ask": "卖"}
END = {"eaten": "被吃", "pulled": "撤单", "out": "移出5档", "far": "走远", "holding": "回到5档"}


def position(frames: list, times: list, ts: int, side: str, price: float, tick: float) -> str:
    """ts 那一刻（最后一帧 ≤ ts）这个价位在盘口的位置：本侧第几档、离本侧最优价几格、最新价。"""
    i = bisect.bisect_right(times, ts) - 1
    if i < 0:
        return ""
    _, bids, asks, last, _ = frames[i]
    levels = bids if side == "bid" else asks
    best = levels[0][0] if levels else None
    no = next((k + 1 for k, (p, _) in enumerate(levels) if p == price), None)
    inside = bool(levels) and min(p for p, _ in levels) <= price <= max(p for p, _ in levels)
    where = f"{SIDE[side]}{no}档" if no else f"{SIDE[side]}5档内这一价已空" if inside else f"{SIDE[side]}5档外"
    gap = f"，离{SIDE[side]}一{round(abs(best - price) / tick)}格" if best is not None else ""
    lp = f"，最新价{last:g}" if last is not None else ""
    return f"{where}{gap}{lp}"


def describe(r: dict, frames: list, times: list, tick: float) -> dict | None:
    """把一条实盘事件写成一句完整的话：在哪挂、挂多少、当时在第几档、判定 / 结束的依据。"""
    ev = r["ev"]
    if ev == "wall_judge":
        side, price, ts = r["side"], r["price"], r["ts_ms"]
        pos = position(frames, times, ts, side, price, tick)
        text = (f"{SIDE[side]}{price:g} 挂{r['size']}手（{pos}）· 判定：{r['result']}"
                f"（门槛{r['threshold']}；本侧5档{r.get('own_total')} / 对面5档{r.get('opp_total')}，对面最大{r.get('opp_max')}）")
        short = "提" if r["result"] == "滑入→提醒" else r["result"][0]
        cat = "弹·补弹" if r["result"] == "滑入→提醒" else "出生·" + r["result"]
        return {"ts": ts, "cat": cat, "side": side, "price": price, "short": short, "text": text}
    if ev == "alert" and r.get("type") == "wall":
        side, price, ts = r["side"], r["price"], r["ts_ms"]
        pos = position(frames, times, ts, side, price, tick)
        text = f"{SIDE[side]}{price:g} 挂{r['size']}手（{pos}）· 弹出 大挂单（门槛{r.get('threshold')}）"
        return {"ts": ts, "cat": "弹·弹出", "side": side, "price": price, "short": "弹", "text": text}
    if ev == "alert" and r.get("type") == "trade":
        side, price, ts = r.get("side"), r.get("price"), r["ts_ms"]
        who = {"buy": "主动买", "sell": "主动卖"}.get(side, "方向未知")
        via = "，被吃的大挂单累计" if r.get("via") else ""
        text = f"{who} {r['size']}手 @{price:g} · 弹出 大成交（门槛{r.get('threshold')}{via}）"
        return {"ts": ts, "cat": "弹·大成交", "side": None, "price": price, "short": "成", "text": text}
    if ev == "wall_end":
        side, price, ts = r["side"], r["price"], r["end_ms"]
        pos = position(frames, times, ts, side, price, tick)
        status = END.get(r["status"], r["status"])
        parts = [f"峰值{r['peak']}手", f"结束时剩{r.get('remain') or 0}手"]
        if r.get("traded") is not None:
            parts.append(f"期间这一价成交{r['traded']}手")
        if r.get("cancelled") is not None:
            parts.append(f"撤{r['cancelled']}手")
        text = f"{SIDE[side]}{price:g} · 结束：{status}（{'，'.join(parts)}；{pos}）{' · 弹出过' if r.get('listed') else ''}"
        return {"ts": ts, "cat": "结束·" + status, "side": side, "price": price,
                "short": {"被吃": "吃", "撤单": "撤", "移出5档": "出", "走远": "远"}.get(status, status[0]), "text": text}
    return None


# 回放口径的状态事件：在（撑 / 打 / 补 / 吃）、移（看不见，默认还在；回来不在了 = 撤单）、争夺（补 / 攻）、破位
LIFE = [("移位", "状态·移位", "移"), ("被吃（", "状态·被吃", "吃"), ("支撑", "状态·在·撑", "撑"), ("被打", "状态·在·打", "打"), ("吃 ", "状态·在·吃", "吃"),
        ("补 +", None, "补"), ("移（", "状态·移", "移"), ("撤单（移", "状态·移·撤单", "撤"), ("撤单", "状态·在·撤单", "撤"),
        ("争夺", "状态·争夺", "争"), ("往上打", "状态·争夺·攻", "攻"), ("往下打", "状态·争夺·攻", "攻"), ("破位", "状态·破位", "破")]
ENDS = {"状态·破位", "状态·移·撤单", "状态·在·撤单", "状态·移位", "状态·被吃"}


def life_events(w: dict, frames: list, times: list, tick: float) -> list:
    """回放口径的过程、状态与结束事件（来自每张单的时间线，每条带发生的价位）：支撑、抗、被打、吃、撤空、补、反攻、
    争夺、重新守住、移出 5 档、撤单（撤一半以上）、破位。回到 5 档只在内部用（判断移出标记），不作为事件。"""
    out = []
    side, price = w["side"], w["price"]
    for ts, k, *where in w["timeline"]:
        hit = next((x for x in LIFE if k.startswith(x[0])), None)
        if not hit:
            continue
        cat = hit[1] or ("状态·争夺·补" if "防守区" in k else "状态·在·补")
        at = where[0] if where and where[0] is not None else price
        pos = position(frames, times, ts, side, price, tick)
        if cat in ENDS:
            t_ = w["totals"]
            fight = (f"争夺中防守区补{t_.get('zone_add', 0)}手、撤{t_.get('zone_cancel', 0)}手，"
                     f"反攻{t_.get('up', 0)}手；") if w["contested"] else ""
            text = (f"{SIDE[side]}{price:g} · {k} · 峰值{w['peak']}手，支撑{w['supports']}次，大单这一价被吃{w['eaten_lots']}手、"
                    f"补{t_.get('wall_add', 0)}手、撤{w['cancel_lots']}手；{fight}存活{w['life']}秒（{pos}）{' · 弹出过' if w['alerted'] else ''}")
        else:
            text = f"{SIDE[side]}{price:g} 的单 · {k}"
        out.append({"ts": ts, "cat": cat, "side": side, "price": at, "short": hit[2], "text": text})
    return out


def session(tag: str, prefix: str) -> dict:
    key = (tag, prefix)
    with _lock:
        if key in _cache:
            return _cache[key]
        frames, thr = load_flow(tag, prefix)
        records = load_records(tag, prefix)
        trades = load_trades(tag, prefix)
        out = {}
        rows = label(tag, prefix, data=(frames, thr, records), trades=trades, out=out)
        ticks = tick_sizes(frames)
        events, live = {}, {}
        # Tick 补记帧是事后写进文件的，文件里不按时间排；查看按时间排好（同一时刻 quote 帧在前）
        frames = {s: sorted(fs, key=lambda f: (f[0], f[4] != "quote")) for s, fs in frames.items()}
        trades = {s: sorted(ts, key=lambda t: t[0]) for s, ts in trades.items()}
        times = {sym: [f[0] for f in fs] for sym, fs in frames.items()}
        # 实盘记录的事件（对照用）
        for r in records:
            sym = r["symbol"]
            item = describe(r, frames.get(sym, []), times.get(sym, []), ticks.get(sym, 1.0))
            if item:
                live.setdefault(sym, []).append(item)
        # 回放口径的事件（页面默认）：回放版判定 / 弹出 + 生命周期过程与结束；大成交弹出沿用实盘记录
        for sym, res in out["result"].items():
            fs, ts_, tk = frames.get(sym, []), times.get(sym, []), ticks.get(sym, 1.0)
            gone = out.get("merged", {}).get(sym, set())    # 并进别的事件的（同价重建、移位过去的）不再单独出生 / 弹出
            for j in res["judges"]:
                if j["wall_id"] in gone:
                    continue
                events.setdefault(sym, []).append(describe({"ev": "wall_judge", **j}, fs, ts_, tk))
            for a in res["alerts"]:
                if a["wall_id"] in gone:
                    continue
                events.setdefault(sym, []).append(describe({"ev": "alert", "type": "wall", **a}, fs, ts_, tk))
        for w in rows:
            sym = w["symbol"]
            fs, ts_, tk = frames.get(sym, []), times.get(sym, []), ticks.get(sym, 1.0)
            events.setdefault(sym, []).extend(life_events(w, fs, ts_, tk))
            if w["promoted_ms"]:                      # 滑入后补提醒
                side, price, ts = w["side"], w["price"], w["promoted_ms"]
                pos = position(fs, ts_, ts, side, price, tk)
                why = "在视野内累计挂住2秒、没撤一半，对面10格内没出现过能和它平衡的单"
                for cat, short, head in (("弹·补弹", "提", "补弹（滑入→提醒）"), ("弹·弹出", "弹", "弹出 大挂单")):
                    events[sym].append({"ts": ts, "cat": cat, "side": side, "price": price, "short": short,
                                        "text": f"{SIDE[side]}{price:g} 挂{w['promoted_size']}手（{pos}）· {head}（{why}；门槛{w['thr']}）"})
        for sym, items in live.items():
            events.setdefault(sym, []).extend(e for e in items if e["cat"] == "弹出·成交")
        for group in (events, live):
            for items in group.values():
                items.sort(key=lambda x: x["ts"])
        all_ts = [f[0] for fs in frames.values() for f in (fs[0], fs[-1])]
        data = {
            "frames": {s: (times[s], fs) for s, fs in frames.items()},
            "trades": {s: ([t[0] for t in ts], ts) for s, ts in trades.items()},
            "meta": {
                "tag": tag, "prefix": prefix, "start": min(all_ts), "end": max(all_ts),
                "columns": [{"symbol": s, "code": s.split(".")[1], "tick": ticks[s]} for s in column_order(list(frames))],
                "thr": {s: sorted(v) for s, v in thr.items()},
                "events": events, "events_live": live,
                "walls": sorted(rows, key=lambda r: r["first_ms"]),
            },
        }
        _cache[key] = data
        return data


@app.get("/")
def index():
    return send_from_directory(STATIC, "replay.html")


@app.get("/<path:name>")
def static_file(name: str):
    return send_from_directory(STATIC, name)


@app.get("/api/tags")
def api_tags():
    return jsonify(tags())


@app.get("/api/session")
def api_session():
    return jsonify(session(request.args["tag"], request.args.get("prefix", "fu"))["meta"])


@app.get("/api/frames")
def api_frames():
    """[t0, t1] 毫秒内各合约的盘口帧（含 Tick 补记帧）和逐笔成交；另带每个合约 t0 之前的最后一帧，播放起点就有盘口。"""
    data = session(request.args["tag"], request.args.get("prefix", "fu"))
    t0, t1 = int(request.args["t0"]), int(request.args["t1"])
    frames, trades = {}, {}
    for s, (times, rows) in data["frames"].items():
        a, b = bisect.bisect_left(times, t0), bisect.bisect_right(times, t1)
        frames[s] = [[f[0], f[1], f[2], f[3], f[4] == "tick"] for f in rows[max(a - 1, 0):b]]
    for s, (times, rows) in data["trades"].items():
        a, b = bisect.bisect_left(times, t0 - 300_000), bisect.bisect_right(times, t1)   # 多带 5 分钟：画“5分钟成交”
        trades[s] = rows[a:b]
    return jsonify({"t0": t0, "t1": t1, "frames": frames, "trades": trades})


if __name__ == "__main__":
    app.run(host="127.0.0.1", port=PORT, threaded=True)

