"""提醒之后的结果统计（第 2 版）：大成交看 5 秒延续，大挂单看 20 秒守住。按品种汇总（期货、期权分开），多空分开。

纯逻辑模块（落盘除外）。时间都用交易所时间（纳秒），价格路径来自盘口买一 / 卖一。

大成交延续（多 = 主动买，空 = 主动卖）
- 计价用中间价（买一卖一平均），避免成交价在买一卖一之间来回跳。
- 延续 = 5 秒内先顺大单方向走到至少 +1 个价位，且在此之前没有逆向满 1 个价位、之后（5 秒内）没有回到起点下方。
- 延续幅度 = 10 秒内最多顺向几个价位（取整）；只在延续的样本里取中位数。

大挂单守住（多 = 买挂单，空 = 卖挂单）
- 攻破 = 提醒后 20 秒内这张挂单被吃或被撤；否则算守住（移出 5 档看不见的不算攻破）。
- 距离 = 挂单这一侧的最优价离挂单几个价位：买挂单看买一（买一 − 挂单价），卖挂单看卖一（挂单价 − 卖一）。
- 延伸 = 第 20 秒的距离 − 提醒那一刻的距离（正数 = 价格被推开）；只在守住的样本里取中位数。

显示：比例总显示；样本 ≥ MIN_N 且比例 ≥ SHOW_WIN 时才显示延续 / 延伸的中位数。
每条结算结果都完整写入 outcomes_v2.jsonl（重启不丢），也交给 on_done 回调（调试记录用）。
"""
from __future__ import annotations

import json
import math
import re
import statistics
from collections import defaultdict, deque
from pathlib import Path

NS = 1_000_000_000
VERSION = 2
CONT_SEC = 5            # 大成交：延续判定窗口
EXT_SEC = 10            # 大成交：延续幅度窗口（也是结算时间）
WALL_SEC = 20           # 大挂单：守住判定窗口（也是结算时间）
MIN_N = 15              # 样本少于这么多不显示延续 / 延伸
SHOW_WIN = 0.6          # 比例达到这么多才显示延续 / 延伸
PATH_KEEP_SEC = 120
RECENT_SEC = 24 * 3600


def product_key(symbol: str) -> str:
    """SHFE.bu2701 -> bu；SHFE.bu2612C6000 -> bu_opt（期权单独统计）。"""
    code = symbol.split(".")[-1]
    head = re.match(r"[A-Za-z]+", code)
    base = head.group(0) if head else code
    return f"{base}_opt" if re.search(r"\d[CP-]", code) else base


def _at(path, t: int):
    """路径里时间 ≤ t 的最后一个点。"""
    hit = None
    for item in path:
        if item[0] > t:
            break
        hit = item
    return hit


class OutcomeBook:
    def __init__(self, path: Path | None = None, on_done=None):
        self.path = Path(path) if path else None
        self.on_done = on_done
        self.best: dict[str, deque] = defaultdict(deque)   # 合约 -> (ts, 买一, 卖一)
        self.ticks: dict[str, float] = {}
        self.pending: list[dict] = []
        self.done: list[dict] = []
        self.by_alert: dict[int, dict] = {}
        self.seen_walls: set = set()
        self._load()

    # ---------- 落盘 ----------
    def _load(self) -> None:
        if not self.path or not self.path.exists():
            return
        for line in self.path.read_text(encoding="utf-8").splitlines():
            try:
                row = json.loads(line)
            except ValueError:
                continue
            if row.get("v") == VERSION:
                self.done.append(row)

    def _save(self, row: dict) -> None:
        if not self.path:
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(row, ensure_ascii=False) + "\n")

    # ---------- 输入 ----------
    def on_book(self, symbol: str, ts: int, bid1: float | None, ask1: float | None, tick: float) -> None:
        if not bid1 or not ask1:
            return
        self.ticks[symbol] = tick or 1.0
        path = self.best[symbol]
        if not path or path[-1][1:] != (bid1, ask1) or ts - path[-1][0] > NS:
            path.append((ts, bid1, ask1))
        while path and path[0][0] < ts - PATH_KEEP_SEC * NS:
            path.popleft()

    def add_trade(self, alert: dict, ts: int) -> None:
        if alert.get("side") not in ("buy", "sell") or alert.get("tags"):
            return    # 方向未知、集合竞价、开盘、断线补差等不计入
        hit = _at(self.best.get(alert["symbol"], ()), ts)
        self.pending.append({
            "kind": "trade", "symbol": alert["symbol"], "alert_id": alert["id"], "t0": ts,
            "side": alert["side"], "dir": 1 if alert["side"] == "buy" else -1,
            "price": alert.get("price"), "size": alert.get("size"), "thr": alert.get("threshold"),
            "via": alert.get("via"), "m0": (hit[1] + hit[2]) / 2 if hit else None,
        })

    def add_wall(self, alert: dict, ts: int) -> None:
        if alert.get("wall_id") in self.seen_walls:
            return    # 同一张挂单只统计一次
        self.seen_walls.add(alert.get("wall_id"))
        hit = _at(self.best.get(alert["symbol"], ()), ts)
        side = alert["side"]
        self.pending.append({
            "kind": "wall", "symbol": alert["symbol"], "alert_id": alert["id"], "wall_id": alert.get("wall_id"),
            "t0": ts, "side": side, "dir": 1 if side == "bid" else -1, "price": alert["price"],
            "size": alert.get("size"), "thr": alert.get("threshold"),
            "best0": (hit[1] if side == "bid" else hit[2]) if hit else None,
        })

    # ---------- 结算 ----------
    def evaluate(self, now_by_symbol: dict[str, int], wall_info=None) -> None:
        """wall_info(wall_id) -> (状态, 结束时刻 ns 或 None)。"""
        keep = []
        for ev in self.pending:
            now = now_by_symbol.get(ev["symbol"])
            span = (EXT_SEC if ev["kind"] == "trade" else WALL_SEC) * NS
            if now is None or now < ev["t0"] + span:
                keep.append(ev)
                continue
            row = self._finish_trade(ev) if ev["kind"] == "trade" else self._finish_wall(ev, wall_info)
            self.done.append(row)
            self.by_alert[row["alert_id"]] = row
            self._save(row)
            if self.on_done:
                self.on_done(row)
        self.pending = keep

    def _base(self, ev: dict) -> dict:
        tick = self.ticks.get(ev["symbol"], 1.0) or 1.0
        return {"v": VERSION, "kind": ev["kind"], "symbol": ev["symbol"], "product": product_key(ev["symbol"]),
                "alert_id": ev["alert_id"], "side": ev["side"], "dir": ev["dir"], "t0_ms": ev["t0"] // 1_000_000,
                "price": ev["price"], "size": ev["size"], "thr": ev["thr"], "tick": tick}

    def _finish_trade(self, ev: dict) -> dict:
        row = self._base(ev)
        row["via"] = ev.get("via")
        tick, m0, t0, d = row["tick"], ev.get("m0"), ev["t0"], ev["dir"]
        row["m0"] = m0
        path = [(ts, (b + a) / 2) for ts, b, a in self.best.get(ev["symbol"], ()) if t0 < ts <= t0 + EXT_SEC * NS]
        if m0 is None:
            row.update(cont5=None, ext10=None, max10=None, first_hit_ms=None, reason="没有盘口")
            return row
        moves = [(ts - t0, (m - m0) / tick * d) for ts, m in path]
        first = next((i for i, (dt, mv) in enumerate(moves) if dt <= CONT_SEC * NS and mv >= 1 - 1e-9), None)
        reason = ""
        if first is None:
            reason = "5秒内没到+1"
        elif any(mv <= -1 + 1e-9 for _, mv in moves[:first]):
            reason = "先逆向满1格"
        elif any(mv < -1e-9 for dt, mv in moves[first:] if dt <= CONT_SEC * NS):
            reason = "到+1后回到起点下方"
        cont = not reason
        top = max((mv for _, mv in moves), default=0)
        row.update(cont5=cont, max10=round(top, 1), ext10=max(math.floor(top + 1e-9), 0) if cont else 0,
                   first_hit_ms=moves[first][0] // 1_000_000 if first is not None else None, reason=reason)
        return row

    def _finish_wall(self, ev: dict, wall_info) -> dict:
        row = self._base(ev)
        tick, side, price = row["tick"], ev["side"], ev["price"]
        status, end_ts = wall_info(ev.get("wall_id")) if wall_info else (None, None)
        broken = status in ("eaten", "pulled") and end_ts is not None and end_ts <= ev["t0"] + WALL_SEC * NS
        hit = _at(self.best.get(ev["symbol"], ()), ev["t0"] + WALL_SEC * NS)
        best20 = (hit[1] if side == "bid" else hit[2]) if hit else None

        def dist(best):
            if best is None:
                return None
            return round(((best - price) if side == "bid" else (price - best)) / tick)

        d0, d20 = dist(ev.get("best0")), dist(best20)
        row.update(best0=ev.get("best0"), d0=d0, best20=best20, d20=d20, status20=status,
                   end_ms=end_ts // 1_000_000 if end_ts else None, broken=broken,
                   reason={"eaten": "被吃", "pulled": "撤单"}.get(status, "") if broken else "",
                   ext=None if broken or d0 is None or d20 is None else d20 - d0)
        return row

    # ---------- 汇总 ----------
    def summary(self, now_ms: int, recent: bool = True) -> dict:
        """{品种: {"trade": {"long": {...}, "short": {...}}, "wall": {...}}}。
        每组：n 样本、win 比例（成交 = 延续，挂单 = 守住）、ext 延续 / 延伸中位数（只取赢的样本）、show 是否显示 ext。"""
        since = now_ms - RECENT_SEC * 1000 if recent else 0
        groups: dict = defaultdict(lambda: {"trade": {"long": [], "short": []}, "wall": {"long": [], "short": []}})
        for row in self.done:
            if row.get("t0_ms", 0) < since:
                continue
            if row["kind"] == "trade" and row.get("cont5") is None:
                continue
            groups[row["product"]][row["kind"]]["long" if row["dir"] > 0 else "short"].append(row)
        out: dict = {}
        for key, kinds in groups.items():
            out[key] = {}
            for kind, sides in kinds.items():
                out[key][kind] = {}
                for side, rows in sides.items():
                    won = [r for r in rows if (r["cont5"] if kind == "trade" else not r["broken"])]
                    exts = [r["ext10"] if kind == "trade" else r["ext"] for r in won]
                    exts = [e for e in exts if e is not None]
                    win = len(won) / len(rows) if rows else None
                    out[key][kind][side] = {
                        "n": len(rows), "win": None if win is None else round(win, 3),
                        "ext": statistics.median(exts) if exts else None,
                        "show": len(rows) >= MIN_N and win is not None and win >= SHOW_WIN,
                    }
        return out

    def outcome_for(self, alert_id: int) -> dict | None:
        row = self.by_alert.get(alert_id)
        if not row:
            return None
        if row["kind"] == "trade":
            return {"kind": "trade", "cont5": row.get("cont5"), "ext10": row.get("ext10"), "reason": row.get("reason")}
        return {"kind": "wall", "broken": row["broken"], "reason": row["reason"], "ext": row["ext"],
                "d0": row["d0"], "d20": row["d20"]}
