"""相对大单判定：与该合约最近 5 分钟的“常见大单量”比倍数。

纯逻辑模块，不读数据库、不联网，便于测试。输入是期货库 ticks 表的一行
（TqSdk 每 0.5 秒一个切片，size 是切片内成交量增量，可能由多笔合并）。
"""
from __future__ import annotations

import bisect
import math
from collections import deque
from dataclasses import asdict, dataclass, field, fields
from datetime import datetime
from zoneinfo import ZoneInfo

BEIJING = ZoneInfo("Asia/Shanghai")
NS = 1_000_000_000

# 只有这些参数允许按合约覆盖。
OVERRIDABLE = ("list_ratio", "notify_ratio", "min_lots")


@dataclass
class Params:
    window_sec: int = 300           # 参考窗口：最近 5 分钟
    min_samples: int = 30           # 窗口内不足时退回“最近 30 个切片”
    fallback_max_age_sec: int = 64800  # 退回时最多看 18 小时前，开盘可沿用上一时段
    top_fraction: float = 0.10      # 常见大单 = 窗口里前 10% 切片的中位数
    list_ratio: float = 5.0         # 进列表的倍数
    notify_ratio: float = 8.0       # 弹窗、响铃的倍数
    huge_ratio: float = 12.0        # 标成超大单的倍数
    min_lots: int = 10              # 绝对手数下限，避免 1 手合约 5 手就提醒
    stale_gap_sec: float = 10.0     # 与上一切片间隔超过它，大切片视为疑似断线补差
    session_gap_sec: float = 300.0  # 间隔超过它视为新交易时段
    open_quiet_sec: float = 60.0    # 开盘后这段时间只标注不弹窗
    notify_on_open: bool = False
    overrides: dict = field(default_factory=dict)  # {"SHFE.bu2611": {"notify_ratio": 6}}

    @classmethod
    def from_dict(cls, raw: dict | None) -> "Params":
        params = cls()
        for item in fields(cls):
            if raw and item.name in raw:
                setattr(params, item.name, raw[item.name])
        params.normalize()
        return params

    def normalize(self) -> None:
        self.window_sec = int(min(max(float(self.window_sec), 30), 3600))
        self.min_samples = int(min(max(float(self.min_samples), 5), 2000))
        self.top_fraction = float(min(max(float(self.top_fraction), 0.01), 0.5))
        self.list_ratio = float(max(float(self.list_ratio), 1.0))
        self.notify_ratio = float(max(float(self.notify_ratio), self.list_ratio))
        self.huge_ratio = float(max(float(self.huge_ratio), self.notify_ratio))
        self.min_lots = int(max(float(self.min_lots), 0))
        self.notify_on_open = bool(self.notify_on_open)
        clean: dict[str, dict] = {}
        for symbol, values in (self.overrides or {}).items():
            picked = {}
            for key in OVERRIDABLE:
                value = (values or {}).get(key)
                if value is None or value == "":
                    continue
                number = float(value)
                if math.isfinite(number) and number >= 0:
                    picked[key] = int(number) if key == "min_lots" else number
            if picked:
                clean[str(symbol)] = picked
        self.overrides = clean

    def for_symbol(self, symbol: str) -> tuple[float, float, int]:
        own = self.overrides.get(symbol, {})
        list_ratio = float(own.get("list_ratio", self.list_ratio))
        notify_ratio = max(float(own.get("notify_ratio", self.notify_ratio)), list_ratio)
        return list_ratio, notify_ratio, int(own.get("min_lots", self.min_lots))

    def to_dict(self) -> dict:
        return asdict(self)


def beijing(ts_ns: int) -> datetime:
    return datetime.fromtimestamp(ts_ns / NS, BEIJING)


def position_label(side: str, d_oi: int | None) -> str:
    """方向 + 持仓变化的常见解读；方向本身是推断值。"""
    if side not in ("buy", "sell") or d_oi is None:
        return ""
    if d_oi > 0:
        return "疑似多开" if side == "buy" else "疑似空开"
    if d_oi < 0:
        return "疑似空平" if side == "buy" else "疑似多平"
    return "换手"


@dataclass
class MarketState:
    symbol: str
    window: deque = field(default_factory=deque)   # (timestamp_ns, size)
    ordered: list = field(default_factory=list)    # 窗口内 size 的有序副本
    prev_ts: int | None = None
    prev_oi: int | None = None
    open_ts: int | None = None
    open_pending: bool = False
    last: dict = field(default_factory=dict)
    processed: int = 0
    last_added: bool = False

    def _evict(self, now_ns: int, params: Params) -> None:
        window_ns = params.window_sec * NS
        max_age_ns = params.fallback_max_age_sec * NS
        while self.window:
            ts, size = self.window[0]
            too_old = ts < now_ns - window_ns and len(self.window) > params.min_samples
            if not (too_old or ts < now_ns - max_age_ns):
                break
            self.window.popleft()
            self.ordered.pop(bisect.bisect_left(self.ordered, size))

    def _add(self, ts: int, size: int) -> None:
        self.window.append((ts, size))
        bisect.insort(self.ordered, size)

    def reference(self, params: Params) -> tuple[float | None, int]:
        """返回 (常见大单量 R, 样本数)；样本不足时 R 为 None。"""
        n = len(self.ordered)
        if n < params.min_samples:
            return None, n
        k = max(1, math.ceil(n * params.top_fraction))
        top = self.ordered[n - k:]
        return float(max(top[(k - 1) // 2], 1)), n

    def process(self, tick: dict, params: Params, day: tuple[float, int | None] | None = None) -> dict | None:
        """处理一个切片；达到列表倍数时返回提醒记录，否则返回 None。

        day = (门槛手数, 当日R)：当日门槛模式（引擎传入），切片 ≥ 门槛即为大成交，只有一个级别；
        不传则沿用旧规则（最近 5 分钟 R 的倍数，分进列表 / 弹出 / 超大三级）。"""
        ts = int(tick["timestamp_ns"])
        size = int(tick["size"])
        if self.prev_ts is not None and ts < self.prev_ts:
            return None
        gap = None if self.prev_ts is None else (ts - self.prev_ts) / NS
        local = beijing(ts)
        tags: list[str] = []

        if gap is None or gap > params.session_gap_sec:
            if local.minute in (29, 59):
                tags.append("集合竞价")
                self.open_pending = True
                self.open_ts = None
            elif local.minute % 30 <= 1:
                self.open_ts = ts
                self.open_pending = False
            else:
                self.open_ts = None
                self.open_pending = False
                if gap is not None:
                    tags.append("长时间无数据后恢复")
        elif self.open_pending:
            self.open_ts = ts
            self.open_pending = False
        if (ts // 1_000_000) % 1000 == 999:
            tags.append("收盘切片")
        if self.open_ts is not None and ts - self.open_ts < params.open_quiet_sec * NS:
            tags.append("开盘")
        stale = gap is not None and gap > params.stale_gap_sec and "集合竞价" not in tags

        self._evict(ts, params)
        reference, samples = self.reference(params)
        ratio = size / reference if reference else None
        list_ratio, notify_ratio, min_lots = params.for_symbol(self.symbol)
        listed = ratio is not None and ratio >= list_ratio and size >= min_lots
        if day is not None:
            threshold, day_r = day
            reference = float(day_r or threshold)
            ratio = size / max(reference, 1)
            listed = size >= threshold
        if stale and listed:
            tags.append(f"间隔{gap:.0f}秒，疑似断线补差")

        oi = tick.get("open_interest")
        oi = int(oi) if oi is not None else None
        d_oi = oi - self.prev_oi if oi is not None and self.prev_oi is not None else None
        side = str(tick.get("side") or "unknown")
        self.last = {
            "timestamp_ns": ts, "price": tick.get("price"), "open_interest": oi,
            "reference": reference, "samples": samples,
        }

        excluded = "集合竞价" in tags or "收盘切片" in tags or (stale and listed)
        if not excluded:
            self._add(ts, size)
        self.last_added = not excluded            # 引擎据此决定这一片是否计入当日分布
        self.prev_ts = ts
        if oi is not None:
            self.prev_oi = oi
        self.processed += 1
        if not listed:
            return None

        suppress = excluded or "长时间无数据后恢复" in tags or (
            "开盘" in tags and not params.notify_on_open)
        level = 1
        if ratio >= notify_ratio:
            level = 2
        if ratio >= max(params.huge_ratio, notify_ratio):
            level = 3
        if day is not None:
            level = 2                             # 只有一个级别：是大单就进列表、弹出、响铃
        return {
            "symbol": self.symbol,
            "ts_ms": ts // 1_000_000,
            "time": local.strftime("%m-%d %H:%M:%S.") + f"{(ts // 1_000_000) % 1000:03d}",
            "price": tick.get("price"),
            "size": size,
            "side": side,
            "side_source": tick.get("side_source") or "unavailable",
            "reference": round(reference, 1),
            "threshold": round(day[0]) if day is not None else None,
            "ratio": round(ratio, 2),
            "samples": samples,
            "d_oi": d_oi,
            "position": position_label(side, d_oi),
            "tags": tags,
            "level": level,
            "notify": level >= 2 and not suppress,
        }
