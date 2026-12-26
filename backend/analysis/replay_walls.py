"""大挂单离线回放：把录下的订单流（data/flow/flow_*.jsonl.gz）按时间顺序喂给实盘同一份 WallTracker，
复现每一次判定（提醒 / 滑入 / 平衡 / 稀疏 / 挪价 / 恢复）和每一张单的结束，用于核对实盘、给候选大单打标签、比较规则。

- 只回放 quote 帧：实盘引擎只拿 quote 快照判断挂单，src = tick 的补记帧只写进文件、没进 WallTracker。
- 门槛：用文件里每分钟一条的 thr 和事件记录里每次判定时的门槛，取该时刻之前最近的一个（门槛是整数，变化很慢）。
- 最小变动价位：从 data/ticks.json 读（没有则从盘口价差推断）。

用法：
    python3 replay_walls.py check 20261104_093553 [品种前缀 fu]   # 与实盘事件记录逐条核对
"""
from __future__ import annotations

import bisect
import gzip
import json
import sys
from collections import Counter, defaultdict, deque
from itertools import count
from pathlib import Path

from walls import WallParams, WallTracker
from lifecycle import (ADD_RATIO, BIG_RATIO, BREAK_SEC, FAR_TICKS, FIGHT_SEC, FLASH_SEC, MOVE_MS, MOVE_SIZE,  # noqa: F401
                       NEAR_TICKS, NOTE_RATIO, PROMOTE_SEC, PULL_RATIO, SHORT_SEC, ZONE_TICKS, WallLife, fate_of, follow_wall)

DATA = Path(__file__).resolve().parent / "data"
NS = 1_000_000_000
MS = 1_000_000


def load_flow(tag: str, prefix: str = "") -> tuple[dict, dict]:
    """返回 (frames, thr)：frames[symbol] = [(ts_ms, bids, asks, last, src)]；thr[symbol] = [(ts_ms, wall_thr)]。"""
    frames, thr = defaultdict(list), defaultdict(list)
    with gzip.open(DATA / "flow" / f"flow_{tag}.jsonl.gz", "rt", encoding="utf-8") as fh:
        for line in fh:
            row = json.loads(line)
            symbol = row.get("s")
            if not symbol or (prefix and not symbol.split(".")[1].startswith(prefix)):
                continue
            if row["t"] == "book":
                frames[symbol].append((row["ts"], [tuple(x) for x in row["b"]], [tuple(x) for x in row["a"]],
                                       row.get("last"), row.get("src", "quote")))
            elif row["t"] == "thr" and row.get("wall_thr") is not None:
                thr[symbol].append((row["ts"], row["wall_thr"]))
    return frames, thr


def load_records(tag: str, prefix: str = "") -> list[dict]:
    rows = []
    for line in (DATA / "records" / f"rec_{tag}.jsonl").open(encoding="utf-8"):
        row = json.loads(line)
        symbol = row.get("symbol")
        if symbol and (not prefix or symbol.split(".")[1].startswith(prefix)):
            rows.append(row)
    return rows


def tick_sizes(frames: dict) -> dict:
    path = DATA / "ticks.json"
    known = json.loads(path.read_text()) if path.exists() else {}
    out = {}
    for symbol, rows in frames.items():
        if known.get(symbol):
            out[symbol] = float(known[symbol])
            continue
        gaps = Counter()
        for _, bids, asks, _, _ in rows[:2000]:
            for levels in (bids, asks):
                prices = sorted(p for p, _ in levels)
                gaps.update(round(b - a, 6) for a, b in zip(prices, prices[1:]) if b > a)
        out[symbol] = min(gaps) if gaps else 1.0
    return out


class ThresholdLine:
    """某合约门槛随时间的折线：取 ts 之前最近一次已知的门槛；最早之前用第一个。"""

    def __init__(self, points: list[tuple[int, float]]):
        points = sorted(points)
        self.ts = [p[0] for p in points]
        self.val = [p[1] for p in points]

    def at(self, ts_ms: int) -> float | None:
        if not self.ts:
            return None
        i = bisect.bisect_right(self.ts, ts_ms) - 1
        return float(self.val[max(i, 0)])


def threshold_lines(thr: dict, records: list[dict]) -> dict:
    points = defaultdict(list)
    for symbol, rows in thr.items():
        points[symbol] += rows
    for row in records:
        if row["ev"] == "wall_judge":
            points[row["symbol"]].append((row["ts_ms"], row["threshold"]))
    return {symbol: ThresholdLine(rows) for symbol, rows in points.items()}


LIVE_OLD = dict(full_view=False, move_dedupe=True, restore_judge=True)   # 2026-11-04 及以前的实盘出生规则


class ReplayWallTracker(WallTracker):
    """回放版挂单判定：2026-11-05 起已并入实盘 walls.py（WallParams 默认值），这里只保留名字兼容。
    “上一帧看得到”= 上一帧买五到卖五整段价格；没有“恢复”；没有出生里的“挪价”（改由生命周期“移位”处理）。"""


def promote_slid(wall: dict, end_ms: int, quote: list, times: list, others: list, tick: float, params: WallParams):
    """滑入的单什么时候补提醒（回放版）：从出现起逐帧看，直到它结束（撤一半以上 / 被吃）——
    - 只累计看得见、这一价还有量的时间；移出视野就暂停，回来接着算，累计满 PROMOTE_SEC 秒就补提醒；
    - 这期间对面一档起 NEAR_TICKS 格以内只要出现过一张能和它平衡的单（它不到那张单的 imbalance_ratio 倍），就不补；
      对面的单包括看得见的档位，和看不见但还没结束、位置记着的大单（按峰值算）。
    返回补提醒的时刻（毫秒）和当时的量；不补返回 None。"""
    side, price = wall["side"], wall["price"]
    first_ms = wall["first_ts"] // MS
    i0, i1 = bisect.bisect_left(times, first_ms), bisect.bisect_right(times, end_ms)
    size, vis_ms, prev_ts, prev_vis = wall["size"], 0, None, False
    step = NEAR_TICKS * (tick or 1) + 1e-9
    for f in quote[i0:i1]:
        ts, bids, asks, _, _ = f
        own, opp = (bids, asks) if side == "bid" else (asks, bids)
        in_view = bool(own) and min(p for p, _ in own) <= price <= max(p for p, _ in own)
        if in_view:
            size = dict(own).get(price, 0)
        if opp:
            best = opp[0][0]
            cands = [n for p, n in opp if abs(p - best) <= step]
            cands += [o["peak"] for o in others if o["first_ms"] <= ts <= o["end_ms"] and abs(o["price"] - best) <= step]
            if size and size < params.imbalance_ratio * max(cands, default=0):
                return None
        if prev_vis and prev_ts is not None:
            vis_ms += ts - prev_ts
        prev_vis, prev_ts = in_view and size > 0, ts
        if in_view and size > 0:
            return ts, size
    return None


def replay_symbol(symbol: str, frames: list, line: ThresholdLine, tick: float,
                  params: WallParams | None = None, tracker_cls=WallTracker) -> dict:
    """回放一个合约。返回 judges（每次判定）、ends（每次结束）、alerts（弹出）、walls（每张单的最终字典）。"""
    params = params or WallParams()
    ids = count(1)
    tracker = tracker_cls(symbol, lambda: next(ids))
    judges, ends, alerts, walls = [], [], [], {}
    for ts_ms, bids, asks, last, src in frames:
        if src != "quote":
            continue
        threshold = line.at(ts_ms)
        if threshold is None:
            continue
        ts = ts_ms * MS
        events = tracker.update(ts, bids, asks, last, params, tick, threshold=threshold)
        tracker.pop_peaks()
        judged, ended = tracker.pop_logs()
        for row in judged:
            judges.append({"symbol": symbol, **row})
        for wall in ended:
            ends.append({"symbol": symbol, "wall_id": wall["id"], "side": wall["side"], "price": wall["price"],
                         "status": wall["status"], "peak": wall["peak"], "listed": wall.get("listed"),
                         "first_ms": wall["first_ts"] // MS, "end_ms": (wall["end_ts"] or 0) // MS})
        for stage, wall in events:
            alerts.append({"symbol": symbol, "ts_ms": ts_ms, "wall_id": wall["id"], "side": wall["side"],
                           "price": wall["price"], "size": wall["size"], "threshold": threshold})
        for wall in tracker.active.values():
            walls[wall["id"]] = wall
    return {"judges": judges, "ends": ends, "alerts": alerts, "walls": walls}


def replay(tag: str, prefix: str = "", params: WallParams | None = None, data: tuple | None = None, rules: str = "live"):
    """data = (frames, thr, records)：已读好的数据（查看页面复用，免得重读文件）。
    rules = live：和实盘同一份判定（用来核对）；replay：回放版判定（ReplayWallTracker）。"""
    tracker_cls = ReplayWallTracker if rules == "replay" else WallTracker
    if rules != "replay":                        # 核对旧记录：用当时的实盘出生规则
        params = params or WallParams(**LIVE_OLD)
    frames, thr, records = data or (*load_flow(tag, prefix), load_records(tag, prefix))
    lines = threshold_lines(thr, records)
    ticks = tick_sizes(frames)
    out = {}
    for symbol in sorted(frames):
        if symbol in lines:
            out[symbol] = replay_symbol(symbol, frames[symbol], lines[symbol], ticks[symbol], params, tracker_cls)
    return out, frames, records, ticks


def load_trades(tag: str, prefix: str = "") -> dict:
    """trades[symbol] = [(ts_ms, price, size, side, big)]，逐笔成交（Tick 序列口径）。"""
    out = defaultdict(list)
    with gzip.open(DATA / "flow" / f"flow_{tag}.jsonl.gz", "rt", encoding="utf-8") as fh:
        for line in fh:
            if '"t":"trade"' not in line:
                continue
            row = json.loads(line)
            if not prefix or row["s"].split(".")[1].startswith(prefix):
                out[row["s"]].append((row["ts"], row["p"], row["n"], row.get("side"), bool(row.get("big"))))
    return out


def label(tag: str, prefix: str = "", data: tuple | None = None, trades: dict | None = None, rules: str = "replay",
          out: dict | None = None) -> list[dict]:
    """给回放出来的每一张达到门槛的单打标签：出生判定、是否提醒、结局、存活、出生时位置与两边对比、期间成交 / 撤单、
    时间线、最佳进场 / 最远出场。出生判定和是否弹出来自实盘同一份 WallTracker；结局按 follow_wall 的回放口径。
    同一价位、在前一张还没结束时实盘重新建的单，并进前一张（是同一张单），不重复列出。"""
    params = WallParams()
    data = data or (*load_flow(tag, prefix), load_records(tag, prefix))
    result, frames, _, ticks = replay(tag, prefix, data=data, rules=rules)
    if out is not None:
        out["result"] = result                   # 查看页面用：回放版的每次判定、弹出
    trades = trades if trades is not None else load_trades(tag, prefix)
    rows = []
    for symbol, res in result.items():
        tick = ticks[symbol]
        # 全部帧（quote + Tick 补记帧）按时间排好、同一时刻只留一帧：生命周期、补提醒、进出场都用它，成交才分得清是哪一帧的
        quote, seen_ts = [], set()
        for f in sorted(frames[symbol], key=lambda f: (f[0], f[4] != "quote")):
            if f[0] not in seen_ts:
                seen_ts.add(f[0])
                quote.append(f)
        times = [f[0] for f in quote]
        tr = trades.get(symbol, [])
        tr_times = [t[0] for t in tr]
        judges = defaultdict(list)
        for j in res["judges"]:
            judges[j["wall_id"]].append(j)
        alerted = {a["wall_id"]: a for a in res["alerts"]}
        lives, merged, moved_in = {}, {}, set()
        ordered = sorted(res["walls"].items(), key=lambda kv: kv[1]["first_ts"])
        for wid, wall in ordered:
            if wid in merged:
                continue
            thr0 = (judges.get(wid) or [{}])[0].get("threshold") or wall["median"]
            life = lives[wid] = follow_wall(wall, quote, times, tr, tr_times, tick, params, thr0)
            segs = [[wall["first_ts"] // MS, wall["price"]]] + life["segments"]
            for oid, other in ordered:
                if oid == wid or oid in lives or other["side"] != wall["side"] or not wall["first_ts"] < other["first_ts"]:
                    continue
                o_ms = other["first_ts"] // MS
                for k, (s_ms, s_price) in enumerate(segs):
                    e_ms = segs[k + 1][0] if k + 1 < len(segs) else life["end_ms"]
                    if other["price"] == s_price and s_ms - MOVE_MS <= o_ms <= e_ms:
                        merged[oid] = wid
                        if k:
                            moved_in.add(oid)      # 移位过去的：实盘当成新单，这里并进原事件，不重新判出生、不继承弹出
                        break
        for oid, wid in merged.items():              # 同一价位重建的单弹出过，算原来那张弹出过（移位过去的不算）
            if oid in alerted and wid not in alerted and oid not in moved_in:
                alerted[wid] = alerted[oid]
        if out is not None:
            out.setdefault("merged", {})[symbol] = set(merged)
        # 对面的单（补提醒时判断平衡用）：每张单的价位、峰值、存活区间
        spans = {"bid": [], "ask": []}
        for wid, wall in ordered:
            if wid in lives:
                spans[wall["side"]].append({"price": wall["price"], "peak": lives[wid]["peak"],
                                            "first_ms": wall["first_ts"] // MS, "end_ms": lives[wid]["end_ms"]})
        for wid, wall in ordered:
            if wid in merged:
                continue
            lf = lives[wid]
            js = judges.get(wid, [])
            first = js[0] if js else {}
            final, end_ms = lf["final"], lf["end_ms"]
            promoted = None
            if first.get("result") == "滑入" and wid not in alerted:
                promoted = promote_slid(wall, end_ms, quote, times, spans["ask" if wall["side"] == "bid" else "bid"], tick, params)
            first_ms = wall["first_ts"] // MS
            life_sec = (end_ms - first_ms) / 1000
            side, price = wall["side"], wall["price"]
            i0 = bisect.bisect_left(times, first_ms)
            levels0 = quote[min(i0, len(quote) - 1)][1 if side == "bid" else 2]
            level_no = next((k + 1 for k, (p, _) in enumerate(levels0) if p == price), None)
            i1 = bisect.bisect_right(times, end_ms)
            segs = [[first_ms, price]] + lf["segments"]
            seg_ts = [x[0] for x in segs]
            # 最佳进场：对手价一（买单看卖一、卖单看买一）离这张单最近的位置；出现那一刻记一次，之后更近就更新
            # 最远出场：同向价一（买单看买一、卖单看卖一）离这张单最远的位置；出现那一刻记一次，之后更远就更新
            gaps, entry, exitp = [], [], []
            for f in quote[i0:i1]:
                price_now = segs[bisect.bisect_right(seg_ts, f[0]) - 1][1]     # 移位后按当前价位算
                own = f[1] if side == "bid" else f[2]
                if own:
                    o = own[0][0]
                    if not exitp or (o > exitp[-1][1] if side == "bid" else o < exitp[-1][1]):
                        exitp.append([f[0], o])
                    if any(p == price_now for p, _ in own):
                        gaps.append(round(abs(o - price_now) / tick))
                opp = f[2] if side == "bid" else f[1]
                if opp and (opp[0][0] > price_now if side == "bid" else opp[0][0] < price_now):   # 穿过挂单价 = 已被吃，不算
                    o = opp[0][0]
                    if not entry or (o < entry[-1][1] if side == "bid" else o > entry[-1][1]):
                        entry.append([f[0], o])
            rows.append({
                "symbol": symbol, "code": symbol.split(".")[1], "side": side, "price": price, "wall_id": wid,
                "first_ms": first_ms, "end_ms": end_ms, "life": round(life_sec, 1),
                "birth": first.get("result"), "rejudge": [j["result"] for j in js[1:]],
                "alerted": wid in alerted or bool(promoted),
                "alert_ms": alerted[wid]["ts_ms"] if wid in alerted else promoted[0] if promoted else None,
                "promoted_ms": promoted[0] if promoted else None, "promoted_size": promoted[1] if promoted else None,
                "final": final, "fate": fate_of(final, life_sec), "went_far": lf["went_far"],
                "supported": lf["supports"] > 0, "supports": lf["supports"], "support_gaps": lf["support_gaps"], "held": lf["held"] > 0,
                "eaten_lots": lf["eaten"], "cancel_lots": lf["cancelled"], "contested": lf["contests"] > 0,
                "contests": lf["contests"], "totals": lf["totals"],
                "size0": first.get("size"), "peak": lf["peak"], "thr": first.get("threshold"),
                "own_total": first.get("own_total"), "opp_total": first.get("opp_total"), "opp_max": first.get("opp_max"),
                "level_no": level_no, "min_gap": min(gaps) if gaps else None, "last_gap": gaps[-1] if gaps else None,
                "traded": lf["eaten"], "merged": sum(1 for v in merged.values() if v == wid),
                "timeline": lf["timeline"], "entry": entry, "exit": exitp, "segments": segs, "moves": lf["moves"],
                "ledger": lf["ledger"], "disp": lf["disp"], "move_ticks": lf["move_ticks"], "stage_end_ms": lf["stage_end_ms"],
                "melt": lf.get("melt"),
            })
    return rows


def check(tag: str, prefix: str = "") -> None:
    """与实盘逐条核对：判定按 (合约, 时间, 方向, 价位, 结果) 对齐，提醒按 (合约, 时间, 方向, 价位) 对齐。"""
    result, _, records, _ = replay(tag, prefix)
    key_j = lambda r: (r["symbol"], r["ts_ms"], r["side"], r["price"], r["result"])
    key_a = lambda r: (r["symbol"], r["ts_ms"], r["side"], r["price"])
    live_j = Counter(key_j(r) for r in records if r["ev"] == "wall_judge")
    live_a = Counter(key_a(r) for r in records if r["ev"] == "alert" and r.get("type") == "wall")
    rep_j = Counter(key_j(r) for res in result.values() for r in res["judges"])
    rep_a = Counter(key_a(r) for res in result.values() for r in res["alerts"])
    for name, live, rep in (("判定", live_j, rep_j), ("提醒", live_a, rep_a)):
        both = sum((live & rep).values())
        print(f"{name}：实盘 {sum(live.values())}，回放 {sum(rep.values())}，一致 {both}，"
              f"只实盘有 {sum((live - rep).values())}，只回放有 {sum((rep - live).values())}")
        for k in list((live - rep).elements())[:5]:
            print("   只实盘", k)
        for k in list((rep - live).elements())[:5]:
            print("   只回放", k)


if __name__ == "__main__":
    if len(sys.argv) >= 3 and sys.argv[1] == "check":
        check(sys.argv[2], sys.argv[3] if len(sys.argv) > 3 else "")
    else:
        print(__doc__)
