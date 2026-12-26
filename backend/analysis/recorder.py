"""调试记录：页面上按一下开始、再按一下停止；期间把大挂单 / 大成交相关的事件逐行写入 data/records/rec_<开始时间>.jsonl。

每行一个 JSON，ev 字段区分事件：
- start / stop：开始、停止（含开启的品种）
- alert：一条提醒（提醒内容 + 当时的 5 档盘口、最新价、当时门槛）
- wall_judge：大挂单的判定过程（提醒 / 滑入 / 平衡 / 稀疏 / 挪价，含本侧 / 对面 5 档总量、对面单档最大、门槛）
- wall_end：跟踪中的大挂单结束（被吃 / 撤走 / 移出 5 档 / 走远，含峰值、结束时剩余、期间成交、撤单量）
- eaten_check：被吃的大挂单是否够大成交门槛（吃掉多少、门槛、结果）
- outcome：提醒结算结果（成交 5 秒延续 / 挂单 20 秒守住，字段见 stats.py）
- scope：记录中途改了记录品种（codes 为空 = 全部）

右键“记录”按钮可选只记录哪些品种：有 symbol 字段的行按其品种过滤，start / stop / scope 始终写。
"""
from __future__ import annotations

import json
import time
from pathlib import Path


class Recorder:
    def __init__(self, folder: Path, allow=None):
        self.folder = Path(folder)
        self.allow = allow          # allow(合约) -> 是否记录；None = 全部记录（右键“记录”按钮选品种）
        self.fh = None
        self.path: Path | None = None
        self.count = 0
        self.started: float | None = None

    @property
    def on(self) -> bool:
        return self.fh is not None

    def start(self, info: dict | None = None) -> None:
        if self.on:
            return
        self.folder.mkdir(parents=True, exist_ok=True)
        self.path = self.folder / f"rec_{time.strftime('%Y%m%d_%H%M%S')}.jsonl"
        self.fh = self.path.open("a", encoding="utf-8")
        self.count = 0
        self.started = time.time()
        self.write({"ev": "start", **(info or {})})

    def stop(self, info: dict | None = None) -> None:
        if not self.on:
            return
        self.write({"ev": "stop", "sec": round(time.time() - (self.started or time.time())), **(info or {})})
        self.fh.close()
        self.fh = None

    def write(self, row: dict) -> None:
        if not self.fh:
            return
        symbol = row.get("symbol")
        if symbol and self.allow and not self.allow(symbol):
            return
        row.setdefault("wall_time", time.strftime("%H:%M:%S"))
        self.fh.write(json.dumps(row, ensure_ascii=False, default=str) + "\n")
        self.fh.flush()
        self.count += 1

    def status(self) -> dict:
        return {"on": self.on, "file": self.path.name if self.path else None, "events": self.count,
                "since": time.strftime("%H:%M:%S", time.localtime(self.started)) if self.started and self.on else None}


class FlowRecorder:
    """逐帧记录：记录期间所有订阅合约的每一次盘口变化、每一笔逐笔成交、每分钟一次门槛，用于还原订单流过程。
    写入 data/flow/flow_<开始时间>.jsonl.gz（与事件记录 data/records/ 分开）。每行一个 JSON，t 字段区分：
    - book：s 合约、ts 交易所时间（毫秒）、b 买 5 档 [[价, 量]…]、a 卖 5 档、last 最新价、vol 日成交、oi 持仓；
      src = tick 表示这一帧 quote 被合并掉了，用 Tick 行自带的 5 档补记（没有 src 的来自 quote）
    - trade：s、ts、p 价格、n 手数、side 方向（buy / sell / unknown）、big 是否判为大成交（Tick 序列逐行，与引擎同口径）
    - thr：s、ts、当时门槛（trade_thr、trade_r、wall_thr、wall_p99、样本数）
    - start / stop：开始、停止
    - scope：记录中途改了记录品种（codes 为空 = 全部）
    """
    FLUSH_SEC = 2.0

    def __init__(self, folder: Path, allow=None):
        self.folder = Path(folder)
        self.allow = allow          # 同 Recorder.allow，按 s 字段（合约）过滤
        self.fh = None
        self.path: Path | None = None
        self.count = 0
        self._flushed = 0.0

    @property
    def on(self) -> bool:
        return self.fh is not None

    def start(self, info: dict | None = None) -> None:
        import gzip
        if self.on:
            return
        self.folder.mkdir(parents=True, exist_ok=True)
        self.path = self.folder / f"flow_{time.strftime('%Y%m%d_%H%M%S')}.jsonl.gz"
        self.fh = gzip.open(self.path, "at", encoding="utf-8")
        self.count = 0
        self.write({"t": "start", "wall_time": time.strftime("%H:%M:%S"), **(info or {})})

    def stop(self, info: dict | None = None) -> None:
        if not self.on:
            return
        self.write({"t": "stop", "wall_time": time.strftime("%H:%M:%S"), **(info or {})})
        self.fh.close()
        self.fh = None

    def write(self, row: dict) -> None:
        if not self.fh:
            return
        symbol = row.get("s")
        if symbol and self.allow and not self.allow(symbol):
            return
        self.fh.write(json.dumps(row, ensure_ascii=False, separators=(",", ":")) + "\n")
        self.count += 1

    def flush(self) -> None:
        """定时刷到磁盘（压缩流可读到这一刻为止的内容）；进程意外退出最多丢最后几秒。"""
        if self.fh and time.time() - self._flushed >= self.FLUSH_SEC:
            self.fh.flush()
            self._flushed = time.time()

    def status(self) -> dict:
        size = self.path.stat().st_size if self.path and self.path.exists() else 0
        return {"on": self.on, "file": self.path.name if self.path else None, "rows": self.count, "mb": round(size / 1e6, 1)}
