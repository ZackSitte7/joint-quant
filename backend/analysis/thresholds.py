"""累计门槛：大成交、大挂单都只和这个合约自己的数据比，样本 = 上一交易日 + 今天（交易日），今天的只增不减。

- 大成交门槛 = TRADE_MULT × R，R = 今天有效成交切片里最大 1% 的中位数。
- 大挂单门槛 = 今天所有挂单峰值的 p99。挂单峰值：同一价位在可见档位内一次连续出现只计一次，取这段时间的最大量
  （挂得越久不会被计得越多）。
- 上一交易日：新交易日一开盘（如夜盘 21:00）不再从零开始，门槛先由上一交易日的样本撑着，今天的样本陆续加进来。
  没有上一交易日记录（新合约、第一次运行）时只用今天的。
- 兜底：夜盘 21:00 开盘后 10 分钟内，或样本（两天合计）不足 MIN_SAMPLES 时，门槛至少 FLOOR_LOTS 手。
- 早盘收集：日盘 09:00 开盘后 10 分钟只收集数据（in_collect），不加兜底；引擎把这期间的大挂单 / 大成交标成
  collecting、不弹出（提醒条上改成手动门槛的合约、全市场大单照常提醒）。夜盘参考的是当天日盘，样本够，照常提醒。
- 交易日：夜盘（18 点以后）算下一个交易日，周五夜盘算下周一；节假日不单独处理。
- 落盘：每个合约按交易日存直方图（手数 -> 次数），只保留最近 KEEP_DAYS 个交易日，重启后接着累计。

纯逻辑模块（落盘除外），不联网。
"""
from __future__ import annotations

import bisect
import json
import math
from collections import Counter
from datetime import datetime, timedelta
from pathlib import Path

from detector import BEIJING, NS

TRADE_MULT = 5          # 大成交倍数（写死，前后胜率才可比）
WALL_PCT = 0.99         # 大挂单分位
TOP_FRACTION = 0.01     # R = 最大 1% 切片的中位数
FLOOR_LOTS = 300        # 开盘 10 分钟 / 样本不足时的兜底
FLOOR_SEC = 600
OPEN_TIMES = ((21, 0),)          # 开盘兜底：只有夜盘（2026-11-09 起日盘开盘改为只收集数据）
COLLECT_TIMES = ((9, 0),)        # 早盘开盘只收集数据、不提醒
COLLECT_SEC = 600
MIN_SAMPLES = 200
KEEP_DAYS = 2


def trading_day(ts_ns: int) -> str:
    local = datetime.fromtimestamp(ts_ns / NS, BEIJING)
    day = local.date()
    if local.hour >= 18:                      # 夜盘属于下一个交易日
        day += timedelta(days=1)
    while day.weekday() >= 5:                 # 周五夜盘 -> 周一
        day += timedelta(days=1)
    return day.strftime("%Y%m%d")


def in_collect(ts_ns: int) -> bool:
    """早盘 09:00 开盘后 COLLECT_SEC 秒内：只收集数据，不提醒。"""
    local = datetime.fromtimestamp(ts_ns / NS, BEIJING)
    minutes = local.hour * 60 + local.minute + local.second / 60
    return any(0 <= minutes - (h * 60 + m) < COLLECT_SEC / 60 for h, m in COLLECT_TIMES)


def in_floor(ts_ns: int) -> bool:
    local = datetime.fromtimestamp(ts_ns / NS, BEIJING)
    minutes = local.hour * 60 + local.minute + local.second / 60
    return any(0 <= minutes - (h * 60 + m) < FLOOR_SEC / 60 for h, m in OPEN_TIMES)


class Samples:
    """有序样本；按手数直方图落盘。"""

    def __init__(self, counts: dict | None = None):
        self.ordered: list[int] = []
        for size, n in (counts or {}).items():
            self.ordered.extend([int(size)] * int(n))
        self.ordered.sort()

    def add(self, size: int) -> None:
        bisect.insort(self.ordered, int(size))

    def __len__(self) -> int:
        return len(self.ordered)

    def top_median(self, fraction: float) -> int | None:
        n = len(self.ordered)
        if not n:
            return None
        k = max(1, math.ceil(n * fraction))
        top = self.ordered[n - k:]
        return top[(k - 1) // 2]

    def quantile(self, q: float) -> int | None:
        n = len(self.ordered)
        return self.ordered[min(n - 1, int(n * q))] if n else None

    def to_counts(self) -> dict:
        return {str(k): v for k, v in sorted(Counter(self.ordered).items())}


def merge_counts(*parts: dict | None) -> dict:
    out: Counter = Counter()
    for part in parts:
        for size, n in (part or {}).items():
            out[str(size)] += int(n)
    return dict(out)


class DayRef:
    """一个合约当天的两份分布（trade / wall 只存今天，落盘用）；算门槛用 *_all = 上一交易日 + 今天。"""

    def __init__(self, day: str, trade: dict | None = None, wall: dict | None = None,
                 prev_day: str | None = None, prev_trade: dict | None = None, prev_wall: dict | None = None):
        self.day = day
        self.prev_day = prev_day
        self.trade = Samples(trade)
        self.wall = Samples(wall)
        self.trade_all = Samples(merge_counts(trade, prev_trade))
        self.wall_all = Samples(merge_counts(wall, prev_wall))

    def add_trade(self, size: int) -> None:
        self.trade.add(size)
        self.trade_all.add(size)

    def add_wall(self, peak: int) -> None:
        self.wall.add(peak)
        self.wall_all.add(peak)

    def trade_r(self) -> int | None:
        return self.trade_all.top_median(TOP_FRACTION) if len(self.trade_all) >= MIN_SAMPLES else None

    def wall_p99(self) -> int | None:
        return self.wall_all.quantile(WALL_PCT) if len(self.wall_all) >= MIN_SAMPLES else None


class Thresholds:
    def __init__(self, path: Path | None = None):
        self.path = Path(path) if path else None
        self.refs: dict[str, DayRef] = {}
        self.history: dict[str, dict] = {}    # 合约 -> {交易日: {"trade": counts, "wall": counts}}
        self.dirty = False
        self._load()

    # ---------- 落盘 ----------
    def _load(self) -> None:
        if not self.path or not self.path.exists():
            return
        try:
            self.history = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            self.history = {}

    def save(self) -> None:
        if not self.path or not self.dirty:
            return
        for symbol, ref in self.refs.items():
            days = self.history.setdefault(symbol, {})
            days[ref.day] = {"trade": ref.trade.to_counts(), "wall": ref.wall.to_counts()}
            for old in sorted(days)[:-KEEP_DAYS]:
                del days[old]
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.history, ensure_ascii=False), encoding="utf-8")
        tmp.replace(self.path)
        self.dirty = False

    # ---------- 取当天的分布（换交易日时自动换新） ----------
    def ref(self, symbol: str, ts_ns: int) -> DayRef:
        day = trading_day(ts_ns)
        ref = self.refs.get(symbol)
        if ref is None or ref.day != day:
            if ref is not None:               # 换日前把旧的一天存进历史
                self.dirty = True
                self.save()
            days = self.history.get(symbol, {})
            saved = days.get(day, {})
            prev_day = max((d for d in days if d < day), default=None)
            prev = days.get(prev_day, {}) if prev_day else {}
            ref = self.refs[symbol] = DayRef(day, saved.get("trade"), saved.get("wall"),
                                             prev_day, prev.get("trade"), prev.get("wall"))
        return ref

    # ---------- 输入 ----------
    def add_trade(self, symbol: str, ts_ns: int, size: int) -> None:
        self.ref(symbol, ts_ns).add_trade(size)
        self.dirty = True

    def add_wall_peak(self, symbol: str, ts_ns: int, peak: int) -> None:
        self.ref(symbol, ts_ns).add_wall(peak)
        self.dirty = True

    # ---------- 门槛 ----------
    def trade_threshold(self, symbol: str, ts_ns: int) -> tuple[float, int | None]:
        """返回 (门槛手数, R)；R 为 None 表示样本不足，门槛用兜底。"""
        r = self.ref(symbol, ts_ns).trade_r()
        threshold = TRADE_MULT * r if r else 0
        if r is None or in_floor(ts_ns):
            threshold = max(threshold, FLOOR_LOTS)
        return float(threshold), r

    def wall_threshold(self, symbol: str, ts_ns: int) -> float:
        p99 = self.ref(symbol, ts_ns).wall_p99()
        threshold = p99 or 0
        if p99 is None or in_floor(ts_ns):
            threshold = max(threshold, FLOOR_LOTS)
        return float(threshold)

    def view(self, symbol: str, ts_ns: int) -> dict:
        ref = self.ref(symbol, ts_ns)
        trade, r = self.trade_threshold(symbol, ts_ns)
        return {"trade_thr": int(trade), "trade_r": r, "wall_thr": int(self.wall_threshold(symbol, ts_ns)),
                "wall_p99": ref.wall_p99(), "floor": in_floor(ts_ns) or r is None or ref.wall_p99() is None,
                "collecting": in_collect(ts_ns),
                "trade_n": len(ref.trade_all), "wall_n": len(ref.wall_all), "day": ref.day,
                "prev_day": ref.prev_day, "trade_today": len(ref.trade), "wall_today": len(ref.wall)}
