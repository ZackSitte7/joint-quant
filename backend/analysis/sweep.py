"""全市场大单：每个品种按昨持仓取前 TOP_N 个期货，只看行情快照（不订阅 Tick），手数超过固定门槛就提醒。

和按品种监控的大挂单 / 大成交是两回事：不看历史、不学门槛、不进胜率统计、不写调试记录。
- 挂单：可见档位里某个价位的挂单 >= 门槛。同一价位一直挂着只提醒一次；它消失（或小于门槛）后再出现，
  距上次提醒满 REARM_SEC 秒才再提醒（价格来回波动时边缘价位进进出出，不重复响）。
- 成交：相邻两个行情快照的日成交量差 >= 门槛。TqSdk 偶尔把几次快照合成一次，这时是几笔之和。
- 档位：上期所 / 能源中心 5 档；大商所等交易所天勤只给 1 档，只能看到买一卖一。
- 常见最大档：每个合约每秒记一次可见档位里最大的挂单，品种取最近 COMMON_SEC 秒的中位数，方便设门槛。

纯逻辑模块，不联网。
"""
from __future__ import annotations

from collections import deque

NS = 1_000_000_000
TOP_N = 5
REARM_SEC = 60
COMMON_SEC = 600
DEFAULT_LOTS = 1000


def pick_top(rows: list[tuple[str, float]], n: int = TOP_N) -> list[str]:
    """rows = [(合约, 昨持仓)]：取昨持仓最大的 n 个（昨持仓缺失当 0）。"""
    def oi(v):
        return v if isinstance(v, (int, float)) and v == v else 0
    return [s for s, _ in sorted(rows, key=lambda r: (-oi(r[1]), r[0]))[:n]]


def infer_trade_side(price, prev_bid, prev_ask) -> str:
    if price is None:
        return ""
    if prev_ask is not None and price >= prev_ask:
        return "buy"
    if prev_bid is not None and price <= prev_bid:
        return "sell"
    return ""


class SweepBook:
    """一个合约的全市场大单判定状态。"""

    def __init__(self, symbol: str, code: str):
        self.symbol = symbol
        self.code = code
        self.active: dict[tuple[str, float], int] = {}     # 当前 >= 门槛的 (方向, 价位) -> 手数
        self.last_alert: dict[tuple[str, float], int] = {}  # (方向, 价位) -> 上次提醒时间
        self.prev: tuple | None = None                       # 上一个快照 (日成交, 最新价, 买一, 卖一)
        self.peaks: deque = deque()                          # (时间, 可见档位最大挂单)，每秒最多一条

    def update(self, ts: int, bids: list, asks: list, volume, price, thr: float) -> list[dict]:
        """bids / asks = [(价格, 手数)]，买一 / 卖一在前。返回本次要提醒的事件（还没编号）。"""
        out = []
        sizes = [v for _, v in bids] + [v for _, v in asks]
        if sizes and (not self.peaks or ts - self.peaks[-1][0] >= NS):
            self.peaks.append((ts, max(sizes)))
        while self.peaks and self.peaks[0][0] < ts - COMMON_SEC * NS:
            self.peaks.popleft()
        if thr > 0:
            now = {}
            for side, levels in (("bid", bids), ("ask", asks)):
                for p, v in levels:
                    if v >= thr:
                        now[(side, p)] = v
            for key, v in now.items():
                if key in self.active:
                    continue
                last = self.last_alert.get(key)
                if last is not None and ts - last < REARM_SEC * NS:
                    continue
                self.last_alert[key] = ts
                out.append({"kind": "wall", "side": key[0], "price": key[1], "size": int(v)})
            self.active = now
            for key in [k for k, t in self.last_alert.items() if ts - t >= REARM_SEC * NS and k not in now]:
                del self.last_alert[key]
        bid1 = bids[0][0] if bids else None
        ask1 = asks[0][0] if asks else None
        if thr > 0 and self.prev is not None and volume is not None and self.prev[0] is not None:
            size = volume - self.prev[0]
            if size >= thr:          # 换交易日日成交归零时 size 为负，不算
                out.append({"kind": "trade", "side": infer_trade_side(price, self.prev[2], self.prev[3]),
                            "price": price, "size": int(size)})
        self.prev = (volume, price, bid1, ask1)
        return out

    def common_peaks(self) -> list[int]:
        return [v for _, v in self.peaks]


def median(values: list) -> int | None:
    if not values:
        return None
    values = sorted(values)
    return int(values[len(values) // 2])


def pick_active(rows: list, n_vol: int, k_chg: int, k_oi: int) -> list[str]:
    """按今天的活跃程度挑：成交量前 n_vol 个 ∪ 涨跌幅绝对值最大的 k_chg 个 ∪ 持仓变化绝对值最大的 k_oi 个（去重，保持入选顺序）。
    rows = [(合约, 成交量, 涨跌幅, 持仓变化)]，缺的数当 0。"""
    def num(v):
        return v if isinstance(v, (int, float)) and v == v else 0
    out = []
    for key, k in ((1, n_vol), (2, k_chg), (3, k_oi)):
        ranked = sorted(rows, key=lambda r: (-abs(num(r[key])), r[0]))
        for r in ranked[:k]:
            if r[0] not in out and (key == 1 or num(r[key]) != 0):
                out.append(r[0])
    return out


def session_slot(local) -> str | None:
    """最近一次“开盘 10 分钟后”的时刻（到了就该按今天的数据重挑）：日盘 09:10、夜盘 21:10。
    local = 北京时间 datetime。返回标识，如 "20261111D"（当天 9:10）/ "20261110N"（前一晚 21:10）。"""
    from datetime import timedelta
    hm = local.hour * 60 + local.minute
    if hm >= 21 * 60 + 10:
        return local.strftime("%Y%m%d") + "N"
    if hm >= 9 * 60 + 10:
        return local.strftime("%Y%m%d") + "D"
    return (local - timedelta(days=1)).strftime("%Y%m%d") + "N"
