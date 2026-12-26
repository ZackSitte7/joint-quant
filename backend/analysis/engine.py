"""实时引擎：独立 TqSdk 连接，按品种订阅，数据只放内存，不写库、不下单。

开启一个品种 = 订阅它全部未到期期货；期权由用户单独加入。
成交：quote 日成交差分先显示（比 Tick 序列早到），再由 TqSdk Tick 序列逐行校对（与 CoinShot 期货采集同口径，
按 id 不合并，normalize_transition 求成交量增量与推断方向）-> detector（大成交，每个快照只判一次）。
盘口：行情快照的买卖档位 -> walls（大挂单）。
全市场大单（sweep.py，可选）：每个品种按昨持仓取前 5 个期货，只订阅行情快照，手数超过固定门槛就提醒（type = "sweep"）。
"""
from __future__ import annotations

import itertools
import json
import math
import os
import queue
import re
import sys
import threading
import time
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timedelta, date
from pathlib import Path
from typing import Any
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parent
REPO = ROOT.parents[1]
sys.path.insert(0, str(REPO / "backend"))

from core.tick_normalizer import infer_side, normalize_transition  # noqa: E402
from core.contract_catalog import PRODUCTS  # noqa: E402
from detector import BEIJING, NS, MarketState, Params  # noqa: E402
from walls import WallParams, WallTracker  # noqa: E402
from lifecycle import LifeBook, WallLife  # noqa: E402
from stats import OutcomeBook  # noqa: E402
from recorder import FlowRecorder, Recorder  # noqa: E402
from thresholds import TRADE_MULT, FLOOR_LOTS, Thresholds, in_collect, trading_day  # noqa: E402
from sweep import DEFAULT_LOTS, SweepBook, median, pick_active, pick_top, session_slot  # noqa: E402
from selection import choose, calendar_view, in_trading_hours
from runtime_store import user_folder, write_json
from delivery_calendar import DeliveryCalendar

SETTINGS_PATH = user_folder("data") / "settings.json"
OUTCOMES_PATH = user_folder("data") / "outcomes_v2.jsonl"   # 第 2 版胜率（成交 5 秒延续、挂单 20 秒守住）；旧的 outcomes.jsonl 不再读取
RECORD_DIR = user_folder("data") / "records"                 # 调试记录：事件（页面“记录”按钮）
FLOW_DIR = user_folder("data") / "flow"                      # 调试记录：订单流逐帧（同一个按钮，单独目录）
FLOW_THR_SEC = 60                                      # 逐帧记录里每隔多久记一次各合约门槛
DAY_REF_PATH = user_folder("data") / "day_ref.json"
DAY_REF_SAVE_SEC = 60
EAT_WAIT_SEC = 2           # 大挂单被吃后等这么久（Tick 成交行到齐）再算吃掉了多少
ENV_PATH = REPO / ".env"
TRADE_KEEP_SEC = 900
PX_KEEP_SEC = 1800         # 每个合约留最近 30 分钟的最新价（大挂单和主力对比位移用）
OPT_LOTS = 300            # 全市场期权门槛默认（手）；用户在提醒条面板自己改
OPT_TOP = 10              # 全市场期权：每个品种看涨、看跌各看几个（开盘前按昨持仓，开盘 10 分钟后按今天的活跃程度）
QUOTE_BATCH = 200         # 候选行情每轮批量订阅这么多个
OPT_CAND = 30             # 全市场期权候选：每个品种看涨、看跌各按昨持仓先订阅这么多，开盘 10 分钟后从里面挑
# 期权按今天挑（看的数量 opt_top = 10 时）：成交量前 6 ∪ 涨跌幅最大 2 ∪ 增减仓最大 2；数量少时按比例缩
FUT_PICK = (3, 1, 1)      # 期货“每品种前 5”模式按今天挑：成交量前 3 ∪ 涨跌幅最大 1 ∪ 增减仓最大 1
SWEEP_TRADES = False      # 全市场 / 单品种大单是否也报成交（2026-11-09 起只报挂单）
FAST_KEEP_SEC = 60          # quote 差分成交只用来补 Tick 行还没到的尾巴，保留 1 分钟足够
MAX_ALERTS = 5000
OPTION_PICK_SEC = 8        # 订阅主力期权后等几秒让成交量到齐再挑
OPTION_REPICK_SEC = 30     # 之后每隔多久按日成交重选一次
OPTION_RELIST_SEC = 1800   # 每隔多久重新查询一次期权清单
OPTION_TOP_N = 4
TICK_SERIES_LEN = 200      # 每个合约保留的 Tick 行数；循环卡顿超过约 100 秒才会丢行           # 看涨、看跌各取日成交最高的几个

# 大成交、大挂单的门槛写死在 thresholds.py（当日累计，前后胜率才可比），不再放在参数里
DEFAULTS = {
    "window_sec": 300,
    # 秒数、分钟数允许小数（如自动收起 0.5 分钟）
    "wall_max_spread_ticks": 10.0, "auto_close_min": 0.0, "promote_hold_sec": 0.0,
    # 自动收起分钟数：成交提醒、挂单提醒打开的面板分开设置，0 = 不收（auto_close_min 为旧版统一设置，仅作兜底）
    "auto_close_trade_min": 0.0, "auto_close_wall_min": 0.0,
}


def catalog() -> list[dict]:
    return [{"code": code, "name": names[-1], "exchange": exchange}
            for exchange, products in PRODUCTS.items() for code, names in products.items()]


def finite(value: Any) -> bool:
    try:
        return math.isfinite(float(value))
    except (TypeError, ValueError):
        return False


def quote_ts_ns(text: str) -> int | None:
    try:
        moment = datetime.strptime(str(text), "%Y-%m-%d %H:%M:%S.%f").replace(tzinfo=BEIJING)
    except ValueError:
        return None
    return int(moment.timestamp() * 1_000_000) * 1000


def stamp(ts_ns: int) -> str:
    moment = datetime.fromtimestamp(ts_ns / NS, BEIJING)
    return moment.strftime("%m-%d %H:%M:%S.") + f"{(ts_ns // 1_000_000) % 1000:03d}"


@dataclass
class Market:
    symbol: str
    product: str
    kind: str                      # future | call | put
    quote: Any
    series: Any                    # TqSdk Tick 序列，成交按行读取
    trade: MarketState
    walls: WallTracker
    name: str = ""
    tick: float = 1.0
    last_dt: str = ""
    last_id: int | None = None
    prev_volume: int | None = None
    prev_price: float | None = None
    prev_bid: float | None = None
    prev_ask: float | None = None
    prev_side: str = "unknown"
    bids: list = field(default_factory=list)
    asks: list = field(default_factory=list)
    last_price: float | None = None
    last_ts: int = 0
    volume: int = 0
    upper_limit: float | None = None
    lower_limit: float | None = None
    day_high: float | None = None             # 当日（交易日）最高 / 最低价，来自交易所行情
    day_low: float | None = None
    trades: deque = field(default_factory=deque)
    # quote 快速路径：日成交差分先显示，Tick 行到了再替换
    q_prev: tuple | None = None     # 上一个 quote 快照 (日成交, 最新价, 买一, 卖一)
    q_ts: int | None = None
    q_side: str = "unknown"
    fast: deque = field(default_factory=deque)   # quote 差分成交 (ts, price, size, side, big)
    last_row_ts: int | None = None  # Tick 序列已处理到的行时戳
    row_gap: int | None = None      # Tick 行最小间隔（纳秒），用于判断 quote 是否可能漏了中间快照
    fed_ts: int | None = None       # 大成交判定已覆盖到的时戳（两条路径共用，保证每个快照只判一次且按顺序）
    judged: dict = field(default_factory=dict)   # quote 已判过的时戳 -> 是否大成交，Tick 行到了沿用
    flow_seen: deque = field(default_factory=lambda: deque(maxlen=64))   # 逐帧记录：最近已记过盘口的时刻（毫秒）
    lives: Any = None               # 大挂单生命周期簿（lifecycle.LifeBook）：状态、并单、补弹、页面徽标
    px_hist: deque = field(default_factory=deque)   # (毫秒, 最新价)，最近 PX_KEEP_SEC 秒：和主力对比位移用
    life_prev_ms: int | None = None # 生命周期上一帧的时刻（毫秒），取两帧之间的成交用


@dataclass
class Product:
    exchange: str
    code: str
    name: str
    futures: list = field(default_factory=list)
    options: list = field(default_factory=list)
    main: str = ""
    option_stage: str = "pending"   # pending -> picking -> done | none
    option_quotes: list = field(default_factory=list)
    option_pick_at: float = 0.0
    created: float = field(default_factory=time.time)
    options_listed_at: float = 0.0
    option_rank: dict = field(default_factory=dict)   # 最近一次挑选时的排名（核对用）
    option_picked_at: float = 0.0
    single: bool = False            # 只监控单独指定的合约（futures / options 就是指定的那几个，不挑期权）


class LiveEngine:
    def __init__(self, settings_path: Path = SETTINGS_PATH, start_paused: bool = False):
        self.settings_path = Path(settings_path)
        saved = self._load()
        self.params = {**DEFAULTS, **{k: v for k, v in saved.get("params", {}).items() if k in DEFAULTS}}
        self.enabled_saved = saved.get("products", [{"exchange": "SHFE", "code": "bu"}])
        self.monitor_paused = start_paused  # 服务启动时默认只运行趋势
        # 不提醒的合约 / 品种（提醒条第一页“提醒”勾掉的；"p:品种" 或合约 key，如 fu2701）：不订阅、不判断
        self.muted: set = {str(x).lower() for x in (saved.get("muted") or [])}
        self.excluded = set(saved.get("excluded") or [])
        self._skipped: dict = {}           # 因为不提醒而没订阅的合约 -> (品种, 类型)，恢复提醒时补订阅
        self._lock = threading.RLock()
        self._commands: queue.Queue = queue.Queue()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        # 编号从启动时刻（毫秒）起算：服务重启后编号只增不减，已打开的页面不会漏收新提醒
        boot = int(time.time() * 1000)
        self._ids = itertools.count(boot)
        self._wall_ids = itertools.count(boot)
        self.products: dict[str, Product] = {}
        self.markets: dict[str, Market] = {}
        self.alerts: deque = deque(maxlen=MAX_ALERTS)
        self.connected = False
        self.error = ""
        self._window_quotes: dict = {}
        self._window_quote_values_cache: dict = {}
        self._window_quote_pending = deque()
        self._window_quote_requested: set = set()
        self._watching: set = set()
        # 提醒之后的结果统计（大成交 / 大挂单分开）；测试用临时设置路径时不落盘
        # 记录品种（右键“记录”按钮勾选）：空 = 全部记录；事件记录与订单流逐帧都只写这些品种的合约
        self.record_codes: list = [self._canon_code(c) for c in (saved.get("record_codes") or [])]
        self.recorder = Recorder(RECORD_DIR if self.settings_path == SETTINGS_PATH else self.settings_path.parent / "records",
                                 allow=self._record_allowed)
        self.flow = FlowRecorder(FLOW_DIR if self.settings_path == SETTINGS_PATH else self.settings_path.parent / "flow",
                                 allow=self._record_allowed)
        self._flow_thr_at = 0.0
        self.outcomes = OutcomeBook(OUTCOMES_PATH if self.settings_path == SETTINGS_PATH else None,
                                    on_done=lambda row: self.recorder.write({"ev": "outcome", **row}))
        self.thresholds = Thresholds(DAY_REF_PATH if self.settings_path == SETTINGS_PATH else None)
        self._saved_at = time.time()
        self._apply_params()
        # 全市场大单：enabled 开关、lots 全局门槛（手）、per 品种单独门槛（0 = 这个品种不看，也不记录）、
        # silent 不播报的品种（照常产生提醒和记录，但 notify = False：不响、不闪、不弹）、
        # vol_rule 全局“符合成交量”（手数 >= 当日累计成交量 × vol_ratio，不达标同样只记录）、vol_per 品种单独开关
        sw = saved.get("sweep") or {}
        self.sweep_cfg = {"enabled": bool(sw.get("enabled", False)), "lots": int(sw.get("lots") or DEFAULT_LOTS),
                          "recent_rule": bool(sw.get("recent_rule", False)),
                          "recent_mult": max(1.0, float(sw.get("recent_mult") or 3)),
                          "per": {self._canon_code(k): int(v) for k, v in (sw.get("per") or {}).items()
                                  if finite(v) and v >= 0},
                          "silent": [self._canon_code(k) for k in (sw.get("silent") or [])],
                          "silent_defaults": int(sw.get("silent_defaults") or 0),
                          "vol_rule": bool(sw.get("vol_rule", False)),
                          "vol_ratio": float(sw["vol_ratio"]) if finite(sw.get("vol_ratio")) else 0.005,
                          "vol_per": {self._canon_code(k): bool(v) for k, v in (sw.get("vol_per") or {}).items()},
                          "scope": sw.get("scope") if sw.get("selection_version") == 2 and sw.get("scope") in ("all", "top5") else "top5",
                          "selection_version": 2,
                          # 期权：每个品种看涨、看跌各取昨持仓前 opt_top 个，用单独的门槛 opt_lots（0 = 不看期权）
                          "opt_lots": int(sw["opt_lots"]) if finite(sw.get("opt_lots")) and sw["opt_lots"] >= 0 else OPT_LOTS,
                          "opt_top": int(sw["opt_top"]) if finite(sw.get("opt_top")) and sw["opt_top"] > 0 else OPT_TOP,
                          # 单品种大单：[{"target": "rb" 或 "SHFE.rb2701", "lots": 手数, "vol": 是否要求成交量}]
                          # 不受全市场总开关和“昨持仓前 5”限制：品种 = 它全部未到期期货，合约 = 那一个（期权也行）
                          "rules": [r for r in (self._norm_rule(x) for x in (sw.get("rules") or [])) if r]}
        self.sweep_opt_symbols: dict[str, list] = {}    # 品种 -> 全市场在看的期权
        self._opt_by_code: dict[str, list] = {}         # 交易所期权清单按品种分好（每天查一次）
        self._opt_exch_todo: list = []
        self._opt_cand: dict[str, list] = {}            # 品种 -> 期权候选（看涨、看跌各按昨持仓前 OPT_CAND）
        self._fut_cand: dict[str, list] = {}            # 品种 -> 期货候选（只在“每品种前 5”模式下用）
        self._cand_quotes: dict = {}                    # 候选的行情对象（挑选用，不判大单）
        self._quote_todo = deque()
        self._rank_misses = {}
        self._last_rank = 0.0
        self._restore_todo = deque()
        self._market_todo = deque()
        self._option_quote_todo = deque()
        self._live_api = None
        self._release_requested = False
        self._contract_meta = {}
        self.delivery = DeliveryCalendar(self.settings_path.parent / "delivery_calendar.json")
        self._calendar_dirty = False
        self._calendar_cache = None
        self._calendar_at = 0
        self._trading_days = []
        self._trading_day_check = None
        self._listings = {}
        try:
            self._listings = json.loads((self.settings_path.parent / "listing_cache.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            pass
        try:
            self._contract_meta = {s: SimpleNamespace(**row) for s, row in json.loads(
                (self.settings_path.parent / "contract_calendar.json").read_text(encoding="utf-8")).items()}
        except (OSError, ValueError, TypeError):
            pass
        self._pick_slot = None                          # 上一次“开盘 10 分钟后重挑”的时段
        self._repick_todo: list = []
        self.sweep_rule_symbols: dict[str, list] = {}   # 规则 target -> 合约
        self.sweep_rule_errors: dict[str, str] = {}
        self._rule_todo: list = []                        # 还没解析成合约的规则 target
        self.sweep_books: dict[str, dict] = {}     # 合约 -> {"book": SweepBook, "quote", "last_dt"}
        self.sweep_lives = {}                     # 仅触发后的事件，使用普通挂单的生命周期
        self._sweep_px = {}
        self.sweep_symbols: dict[str, list] = {}   # 品种 -> 选中的合约
        self._sweep_todo: list = []                 # 还没挑合约的品种 (交易所, 品种)
        self._sweep_day = None
        self.sweep_error = ""

    # ---------- 设置 ----------
    def _listing(self, api, ins_class, exchange, code=None):
        key = '|'.join((ins_class, exchange, code or ''))
        cached = self._listings.get(key) or {}
        if time.time() - cached.get('at', 0) < 1800:
            return list(cached['symbols'])
        args = dict(ins_class=ins_class, exchange_id=exchange, expired=False)
        if code:
            args['product_id'] = code
        symbols = list(api.query_quotes(**args))
        self._listings[key] = {'at': time.time(), 'symbols': symbols}
        write_json(self.settings_path.parent / 'listing_cache.json', self._listings)
        return symbols

    def _load(self) -> dict:
        try:
            return json.loads(self.settings_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}

    def _save(self) -> None:
        self.settings_path.parent.mkdir(parents=True, exist_ok=True)
        data = {"params": self.params, "muted": sorted(self.muted), "excluded": sorted(self.excluded),
                "products": self._products_saved(),
                "monitor_paused": self.monitor_paused,
                "sweep": self.sweep_cfg,
                "record_codes": self.record_codes}
        write_json(self.settings_path, data)

    def _products_saved(self) -> list:
        """开启的品种；只监控单个合约的品种带 symbols（重启后只恢复这几个合约）。"""
        if self.monitor_paused:
            return list(self.enabled_saved)
        current = [{"exchange": p.exchange, "code": p.code,
                    **({"symbols": p.futures + p.options} if p.single else {"options": list(p.options)})}
                   for p in self.products.values()]
        return current + [item for item in getattr(self, "_restore_todo", []) if item["code"] not in self.products]

    def _apply_params(self) -> None:
        p = self.params
        self.trade_params = Params.from_dict({"window_sec": p["window_sec"]})
        if not hasattr(self, "wall_params"):
            self.wall_params = WallParams()
        self.wall_params.max_spread_ticks = float(p["wall_max_spread_ticks"])
        self.wall_params.window_sec = int(p["window_sec"])
        self.wall_params.promote_hold_sec = float(p["promote_hold_sec"])

    def update_params(self, raw: dict) -> dict:
        with self._lock:
            for key, value in (raw or {}).items():
                if key in DEFAULTS and finite(value) and float(value) >= 0:
                    self.params[key] = type(DEFAULTS[key])(float(value)) if isinstance(DEFAULTS[key], int) else float(value)
            self._apply_params()
            self._save()
            return dict(self.params)

    @staticmethod
    def _canon_code(code) -> str:
        """品种代码还原成目录里的写法：郑商所、中金所是大写（FG、IF），提醒条那边统一转成了小写。"""
        code = str(code)
        for products in PRODUCTS.values():
            for name in products:
                if name.lower() == code.lower():
                    return name
        return code

    def _norm_rule(self, raw) -> dict | None:
        """单品种大单规则：target 是品种（rb）或合约（rb2701 / SHFE.rb2701，期权也行），统一成目录里的写法。"""
        if not isinstance(raw, dict) or not finite(raw.get("lots")) or float(raw["lots"]) <= 0:
            return None
        text = str(raw.get("target") or "").strip()
        text = text.split(".", 1)[1] if "." in text else text
        m = re.match(r"([A-Za-z]+)(.*)$", text)
        if not m:
            return None
        code = self._canon_code(m.group(1))
        exchange = next((ex for ex, prods in PRODUCTS.items() if code in prods), None)
        if exchange is None:
            return None
        target = f"{exchange}.{code}{m.group(2)}" if m.group(2) else code
        return {"target": target, "lots": int(float(raw["lots"])), "vol": bool(raw.get("vol"))}

    def _rule_of(self, symbol: str, code: str) -> dict | None:
        """这个合约适用的单品种大单规则：合约规则优先，其次品种规则。"""
        rules = self.sweep_cfg["rules"]
        hit = next((r for r in rules if r["target"] == symbol), None)
        return hit or next((r for r in rules if r["target"] == code
                            and symbol in self.sweep_rule_symbols.get(code, [])), None)

    def update_sweep(self, raw: dict) -> dict:
        """{"enabled": bool} / {"lots": n} / {"vol_rule": bool} / {"vol_ratio": 0.005}；
        {"code": "rb", "lots": n 或 null（恢复用全局）, "silent": bool, "vol": bool 或 null（跟随全局）}，三项可任选。
        lots = 0 表示这个品种不看；silent = true 表示还看、还记录，但不播报。"""
        raw = raw or {}
        with self._lock:
            cfg = self.sweep_cfg
            if "enabled" in raw:
                cfg["enabled"] = bool(raw["enabled"])
            if raw.get("scope") in ("all", "top5") and raw["scope"] != cfg["scope"]:
                cfg["scope"] = raw["scope"]
                self._sweep_day = None                      # 重新挑合约
                self.sweep_symbols.clear()
                self._sweep_prune()
            if finite(raw.get("opt_lots")) and float(raw["opt_lots"]) >= 0:
                was = cfg.get("opt_lots")
                cfg["opt_lots"] = int(float(raw["opt_lots"]))
                if bool(was) != bool(cfg["opt_lots"]):      # 打开 / 关掉期权：重新挑合约
                    self._sweep_day = None
                    if not cfg["opt_lots"]:
                        self.sweep_opt_symbols.clear()
                        self._sweep_prune()
            if "vol_rule" in raw:
                cfg["vol_rule"] = bool(raw["vol_rule"])
            if "recent_rule" in raw:
                cfg["recent_rule"] = bool(raw["recent_rule"])
            if finite(raw.get("recent_mult")) and float(raw["recent_mult"]) >= 1:
                cfg["recent_mult"] = float(raw["recent_mult"])
            if isinstance(raw.get("rules"), list):          # 单品种大单：整份替换
                rules, seen = [], set()
                for r in (self._norm_rule(x) for x in raw["rules"]):
                    if r and r["target"] not in seen:
                        seen.add(r["target"])
                        rules.append(r)
                cfg["rules"] = rules
                self._rule_todo = [r["target"] for r in rules]
                for target in list(self.sweep_rule_symbols):
                    if target not in seen:
                        self.sweep_rule_symbols.pop(target)
                        self.sweep_rule_errors.pop(target, None)
                self._sweep_prune()
            if finite(raw.get("vol_ratio")) and 0 < float(raw["vol_ratio"]) < 1:
                cfg["vol_ratio"] = float(raw["vol_ratio"])
            if raw.get("code"):
                code = self._canon_code(raw["code"])
                was_off = self._sweep_off(code)
                if "lots" in raw:
                    lots = raw["lots"]
                    if lots is None or lots == "":
                        cfg["per"].pop(code, None)
                    elif finite(lots) and float(lots) >= 0:
                        cfg["per"][code] = int(float(lots))
                if "silent" in raw:
                    if raw["silent"] and code not in cfg["silent"]:
                        cfg["silent"].append(code)
                    elif not raw["silent"] and code in cfg["silent"]:
                        cfg["silent"].remove(code)
                if "vol" in raw:
                    if raw["vol"] is None:
                        cfg["vol_per"].pop(code, None)
                    else:
                        cfg["vol_per"][code] = bool(raw["vol"])
                if self._sweep_off(code) and not was_off:          # 改成不播报 / 门槛 0：不再订阅
                    self.sweep_symbols.pop(code, None)
                    self.sweep_opt_symbols.pop(code, None)
                    self._sweep_prune()
                elif was_off and not self._sweep_off(code) and cfg["enabled"]:   # 恢复：重新挑这个品种
                    exchange = next((ex for ex, prods in PRODUCTS.items() if code in prods), None)
                    if exchange:
                        self._sweep_todo.insert(0, (exchange, code))
                        self._opt_only = {*getattr(self, "_opt_only", set()), code}
                        self._opt_exch_todo.insert(0, exchange)
            elif "lots" in raw and finite(raw["lots"]) and float(raw["lots"]) > 0:
                cfg["lots"] = int(float(raw["lots"]))
            self._save()
            return self.sweep_view()

    def _sweep_off(self, code: str) -> bool:
        """这个品种在全市场里选了不提醒：不播报、门槛 0，或在提醒条上整个品种不提醒。这样的不订阅、不记录。"""
        return (code in self.sweep_cfg["silent"] or self.sweep_cfg["per"].get(code) == 0
                or f"p:{code.lower()}" in self.muted)

    def _sweep_thr(self, code: str) -> int:
        per = self.sweep_cfg["per"].get(code)
        return int(per) if per is not None else int(self.sweep_cfg["lots"])

    def _sweep_vol_on(self, code: str) -> bool:
        per = self.sweep_cfg["vol_per"].get(code)
        return self.sweep_cfg["vol_rule"] if per is None else per

    def sweep_view(self) -> dict:
        cfg = self.sweep_cfg
        names = {code: names[-1] for prods in PRODUCTS.values() for code, names in prods.items()}
        products = {}
        for code, symbols in self.sweep_symbols.items():
            peaks = [v for s in symbols if s in self.sweep_books for v in self.sweep_books[s]["book"].common_peaks()]
            products[code] = {"name": names.get(code, code), "symbols": symbols, "common": median(peaks),
                              "thr": self._sweep_thr(code)}
        rules = [{**r, "symbols": [s.split(".")[-1] for s in self.sweep_rule_symbols.get(r["target"], [])],
                  "error": self.sweep_rule_errors.get(r["target"], ""),
                  "pending": r["target"] in self._rule_todo} for r in cfg["rules"]]
        # 每个在看的合约的当日成交量（提醒条小面板算“成交量 × 全市场比例”的参考手数用）
        volumes = {s: int(it["quote"].volume) for s, it in self.sweep_books.items() if finite(it["quote"].volume)}
        return {"enabled": cfg["enabled"], "scope": cfg["scope"], "opt_lots": cfg["opt_lots"], "opt_top": cfg["opt_top"],
                "opt_contracts": sum(len(v) for v in self.sweep_opt_symbols.values()), "lots": cfg["lots"], "per": dict(cfg["per"]), "silent": list(cfg["silent"]),
                "vol_rule": cfg["vol_rule"], "vol_ratio": cfg["vol_ratio"], "vol_per": dict(cfg["vol_per"]),
                "recent_rule": cfg["recent_rule"], "recent_mult": cfg["recent_mult"],
                "contracts": len(self.sweep_books), "pending": len(self._sweep_todo) if cfg["enabled"] else 0,
                "error": self.sweep_error, "products": products, "rules": rules, "volumes": volumes,
                "loading_quotes": len(self._quote_todo) + len(self._option_quote_todo),
                "restoring": len(self._restore_todo) + len(self._market_todo),
                "release_pending": self._release_requested,
                "calendar": self._calendar_view()}

    def _calendar_view(self):
        if self._calendar_cache is None or time.time() - self._calendar_at > 30:
            self._calendar_at = time.time()
            self._calendar_cache = calendar_view(self._contract_meta, datetime.now(BEIJING).date().isoformat())
        today = datetime.now(BEIJING).date().isoformat()
        official = self.delivery.view(today, self._trading_days)
        view = dict(self._calendar_cache)
        view['today'] = official['today'] + view['today']
        upcoming = official['next'] + view['next']
        nearest = min((r['date'] for r in upcoming), default=None)
        view['next'] = [r for r in upcoming if r['date'] == nearest]
        missing = '、'.join(official['missing'])
        view['delivery_note'] = ('官方日历后台更新中。' if official['loading'] else '') + (
            f'日历尚未核实：{missing}；不以到期日代替交割日。' if missing else '交割日期来自交易所公开参数。')
        if not self._trading_days:
            view['delivery_note'] += ' 中金所国债交割日期等待有效交易日历。'
        return view

    def _required_today(self):
        return {r['symbol'] for r in self._calendar_view()['today']}

    def _remember_contracts(self, info):
        for _, row in info.iterrows():
            symbol = row.get("instrument_id")
            if not symbol:
                continue
            data = {k: row.get(k) for k in ("ins_class", "expire_datetime", "last_exercise_datetime", "delivery_year", "delivery_month")}
            data = {k: (float(v) if finite(v) else v if isinstance(v, str) else None) for k, v in data.items()}
            self._contract_meta[symbol] = SimpleNamespace(**data)
        self._calendar_dirty = True

    def _sweep_prune(self) -> None:
        """去掉既不在“前 5”（全市场开着时）、也不在任何单品种大单规则里的合约。"""
        wanted = {s for syms in self.sweep_rule_symbols.values() for s in syms}
        if self.sweep_cfg["enabled"]:
            off = {c for c in set(self.sweep_symbols) | set(self.sweep_opt_symbols) if self._sweep_off(c)}
            wanted |= {s for c, syms in self.sweep_symbols.items() if c not in off for s in syms if not self._is_muted(s, c)}
            if self.sweep_cfg.get("opt_lots"):
                wanted |= {s for c, syms in self.sweep_opt_symbols.items() if c not in off
                           for s in syms if not self._is_muted(s, c)}
        for e in self.sweep_lives.values():
            life, symbol = e["life"], e["symbol"]
            code = self._canon_code((re.match(r"[A-Za-z]+", symbol.split(".")[-1]) or [""])[0])
            if self._is_muted(symbol, code) or self._sweep_off(code):
                if life.final is None:
                    life._end("stopped", e["last_ms"], "用户停止监控", life.W)
                life.tail_open = False
            elif life.final is None or life.tail_open:
                wanted.add(symbol)
        for symbol in [s for s in self.sweep_books if s not in wanted]:
            self.sweep_books.pop(symbol, None)

    def _sweep_option_list(self, api, exchange: str) -> None:
        """一个交易所的全部未到期期权，按品种（合约代码前面的字母）分好，挑合约时用。"""
        try:
            symbols = self._listing(api, "OPTION", exchange)
        except Exception as error:
            self.sweep_error = f"{exchange} 期权清单：{error}"
            return
        only = getattr(self, "_opt_only", None)      # 只是为恢复的品种重查：别的品种已经挑过，不要再放进来
        for s in symbols:
            m = re.match(r"[A-Za-z]+", s.split(".")[-1])
            if m:
                c = self._canon_code(m.group(0))
                if not only or c in only:
                    self._opt_by_code.setdefault(c, []).append(s)
        self._opt_only = None

    def _pick_options_top(self, api, options: list, code: str) -> list:
        """看涨、看跌各按昨持仓取前 OPT_CAND 个作候选（订阅行情，开盘 10 分钟后从里面按今天的数据挑），
        先返回各自昨持仓前 opt_top 个顶着。不提醒的期权合约不要。"""
        options = [o for o in options if not self._is_muted(o, code)]
        if not options or self._sweep_off(code):
            return []
        info = api.query_symbol_info(options)
        self._remember_contracts(info)
        n = int(self.sweep_cfg.get("opt_top") or OPT_TOP)
        out, cand = [], []
        required = self._required_today()             # 今天到期的照样必看
        for cls in ("CALL", "PUT"):
            rows = [(r["instrument_id"], r["pre_open_interest"]) for _, r in info.iterrows()
                    if str(r.get("option_class")) == cls]
            # 候选限量：昨持仓前 OPT_CAND 个 + 今天到期的。原来是全部期权（全市场两万多个）一起订阅，
            # 一个一个订、每订一个天勤都要重发整张名单，循环被拖住，品种一直挑不完
            top = pick_top(rows, OPT_CAND)
            top += [s for s, _ in rows if s in required and s not in top]
            cand.append(top)
        self._opt_cand[code] = cand
        self._quote_todo.extend(s for group in cand for s in group if s not in self._cand_quotes)
        return out

    def _active_rows(self, symbols: list) -> list:
        """[(合约, 今天成交量, 涨跌幅, 持仓变化)]；没成交的（还没开盘）不算。"""
        rows = []
        for s in symbols:
            q = self._cand_quotes.get(s)
            if q is None or not finite(q.volume) or q.volume <= 0:
                continue
            base = q.pre_settlement if finite(getattr(q, "pre_settlement", None)) and q.pre_settlement > 0 else None
            chg = (q.last_price - base) / base if base and finite(q.last_price) else 0
            doi = (q.open_interest - q.pre_open_interest) if finite(q.open_interest) and finite(q.pre_open_interest) else 0
            rows.append((s, float(q.volume), chg, doi))
        return rows

    def _sweep_rerank(self, code: str) -> None:
        """按今天的成交量、涨跌幅、增减仓重挑这个品种（期权；“每品种前 5”模式下的期货）。还没开盘（没成交）就不动。"""
        changed = False
        if code in self._opt_cand and self.sweep_cfg.get("opt_lots"):
            n = 6
            n_vol = max(1, n - 4)                     # 10 个 = 成交量 6 + 涨跌 2 + 增减仓 2；少于 10 个按比例缩
            k_chg = (n - n_vol + 1) // 2
            picked = []
            for group in self._opt_cand[code]:
                picked += choose([s for s in group if not self._is_muted(s, code)], self._cand_quotes, n,
                                 datetime.now(BEIJING).date().isoformat(), option=True, required=self._required_today())
            picked = self._retain_ranked(code + ':opt', picked, self.sweep_opt_symbols.get(code, []))
            if picked != self.sweep_opt_symbols.get(code):
                self.sweep_opt_symbols[code] = picked
                changed = True
        if code in self._fut_cand and self.sweep_cfg.get("scope") == "top5":
            rows = self._fut_cand[code]
            if rows:
                picked = choose([s for s in rows if not self._is_muted(s, code)], self._cand_quotes, 3,
                                datetime.now(BEIJING).date().isoformat(), required=self._required_today())
                picked = self._retain_ranked(code + ':fut', picked, self.sweep_symbols.get(code, []))
                if picked != self.sweep_symbols.get(code):
                    self.sweep_symbols[code] = picked
                    changed = True
        if changed:
            self._sweep_prune()
        for symbol in self.sweep_opt_symbols.get(code, []) + self.sweep_symbols.get(code, []):
            if symbol not in self.sweep_books and symbol not in self.markets and symbol in self._cand_quotes:
                self.sweep_books[symbol] = {"book": SweepBook(symbol, code), "quote": self._cand_quotes[symbol],
                                            "last_dt": None, "opt": symbol in self.sweep_opt_symbols.get(code, [])}

    def _retain_ranked(self, key, picked, old):
        now = time.time()
        for symbol in old:
            token = (key, symbol)
            if symbol in picked or self._is_muted(symbol):
                self._rank_misses.pop(token, None)
                continue
            first = self._rank_misses.setdefault(token, now)
            if now - first < 300:
                picked.append(symbol)
        for symbol in picked:
            if symbol not in old:
                self._rank_misses.pop((key, symbol), None)
        return picked

    def _sweep_resolve_rule(self, api, target: str) -> None:
        """把一条单品种大单规则解析成合约并订阅行情：品种 = 全部未到期期货，合约 = 校验存在且未到期。"""
        symbols, error = [], ""
        try:
            if "." in target:
                info = api.query_symbol_info([target])
                ok = [r["instrument_id"] for _, r in info.iterrows()
                      if r.get("instrument_id") == target and not bool(r.get("expired"))]
                symbols = ok
                error = "" if ok else "找不到这个未到期合约"
            else:
                exchange = next(ex for ex, prods in PRODUCTS.items() if target in prods)
                symbols = sorted(self._listing(api, "FUTURE", exchange, target))
                error = "" if symbols else "没有未到期期货"
            quotes = {s: api.get_quote(s) for s in symbols}
        except Exception as exc:
            symbols, quotes, error = [], {}, str(exc)
        with self._lock:
            if not any(r["target"] == target for r in self.sweep_cfg["rules"]):
                return                                   # 解析期间规则被删了
            self.sweep_rule_symbols[target] = symbols
            self.sweep_rule_errors[target] = error
            code = target.split(".")[-1] if "." not in target else None
            for symbol in symbols:
                if symbol not in self.sweep_books:
                    c = code or self._canon_code(re.match(r"[A-Za-z]+", symbol.split(".")[-1]).group(0))
                    self.sweep_books[symbol] = {"book": SweepBook(symbol, c), "quote": quotes[symbol], "last_dt": None}
            self._sweep_prune()

    def _sweep_step(self, api) -> None:
        """每轮循环：挑一个品种的前 5 个合约（全部挑完、到了新交易日再挑一遍），解析一条单品种大单规则，
        然后判一遍所有在看合约的新快照。全市场关着时只看单品种大单规则里的合约。"""
        enabled = self.sweep_cfg["enabled"]
        active_symbols = {e['symbol'] for e in self.sweep_lives.values() if e['life'].final is None or e['life'].tail_open}
        for symbol, item in self.sweep_books.items():
            if "series" not in item and symbol in active_symbols:
                item["series"] = api.get_tick_serial(symbol, data_length=TICK_SERIES_LEN)
                break
        # 候选行情批量订阅：一次一批（天勤每次订阅都发整张名单，一个一个订会越来越慢）
        batch = []
        while self._quote_todo and len(batch) < QUOTE_BATCH:
            symbol = self._quote_todo.popleft()
            if not self._is_muted(symbol) and symbol not in self._cand_quotes and symbol not in batch:
                batch.append(symbol)
        if batch:
            for symbol, quote in zip(batch, api.get_quote_list(batch)):
                self._cand_quotes[symbol] = quote
        # 主力比较只保留已触发事件及其主力的价格，不存整个候选池的历史。
        needed = {e['symbol'] for e in self.sweep_lives.values()}
        for e in self.sweep_lives.values():
            code = self._canon_code((re.match(r"[A-Za-z]+", e['symbol'].split('.')[-1]) or [''])[0])
            main = self._main_of(SimpleNamespace(product=code))
            if main:
                needed.add(main)
        for s in needed:
            q = self._cand_quotes.get(s) or (self.sweep_books.get(s) or {}).get('quote')
            if q is None or not finite(q.last_price):
                continue
            ns = quote_ts_ns(q.datetime)
            if ns is None:
                continue
            hist = self._sweep_px.setdefault(s, deque())
            ms = ns // 1_000_000
            if not hist or hist[-1][0] < ms:
                hist.append((ms, float(q.last_price)))
            while hist and ms - hist[0][0] > PX_KEEP_SEC * 1000:
                hist.popleft()
        for s in list(self._sweep_px):
            if s not in needed:
                del self._sweep_px[s]
        if time.time() - self._last_rank >= (300 if not self._quote_todo else 10):
            self._last_rank = time.time()
            self._repick_todo = sorted(set(self._opt_cand) | set(self._fut_cand))
        if not enabled and (self.sweep_symbols or self._sweep_todo or self.sweep_opt_symbols):
            with self._lock:
                self.sweep_symbols.clear()
                self.sweep_opt_symbols.clear()
                self._sweep_todo = []
                self._sweep_prune()
        if not enabled and not self.sweep_cfg["rules"]:
            self._sweep_day = None
            return
        day = trading_day(time.time_ns())
        if day != self._sweep_day:
            self._sweep_day = day
            self._sweep_todo = [(ex, code) for ex, prods in PRODUCTS.items() for code in prods] if enabled else []
            self._rule_todo = [r["target"] for r in self.sweep_cfg["rules"]]
            # 期权清单：先按交易所各查一次（一次拿到这个交易所全部未到期期权），挑合约时按品种取
            self._opt_exch_todo = list(PRODUCTS) if enabled and self.sweep_cfg.get("opt_lots") else []
            self._opt_by_code = {}
        if enabled and not self._sweep_todo and not self.sweep_symbols:
            self._sweep_todo = [(ex, code) for ex, prods in PRODUCTS.items() for code in prods]   # 刚打开总开关
        slot = session_slot(datetime.now(BEIJING))
        if slot != self._pick_slot:                   # 到了 9:10 / 21:10（或刚启动）：排队把每个品种按今天的数据重挑一遍
            self._pick_slot = slot
            self._repick_todo = sorted(set(self._opt_cand) | set(self._fut_cand))
        if self._rule_todo:
            self._sweep_resolve_rule(api, self._rule_todo.pop(0))
        elif self._opt_exch_todo:
            self._sweep_option_list(api, self._opt_exch_todo.pop(0))
        elif self._sweep_todo:
            exchange, code = self._sweep_todo.pop(0)
            picked, quotes = [], {}
            if self._sweep_off(code):                 # 不播报 / 门槛 0 / 整个品种不提醒：不订阅（规则里点名的照样看）
                self._opt_by_code.pop(code, None)
                return self._sweep_judge()
            try:
                futures = self._listing(api, "FUTURE", exchange, code)
                futures = [f for f in futures if not self._is_muted(f, code)]
                if futures and self.sweep_cfg.get("scope", "all") == "all":
                    picked = sorted(futures)                 # 全部未到期期货（默认）
                elif futures:                                # 每品种前 5：先按昨持仓，开盘 10 分钟后按今天的活跃程度重挑
                    info = api.query_symbol_info(futures)
                    self._remember_contracts(info)
                    picked = pick_top([(r["instrument_id"], r["pre_open_interest"]) for _, r in info.iterrows()])
                    self._fut_cand[code] = sorted(futures)
                    self._quote_todo.extend(s for s in futures if s not in self._cand_quotes)
                    picked = []
                opts = self._pick_options_top(api, self._opt_by_code.pop(code, []), code) if self.sweep_cfg.get("opt_lots") else []
                if picked or opts:
                    quotes = {s: api.get_quote(s) for s in picked + opts}
            except Exception as error:
                self.sweep_error = f"{code}：{error}"
                opts = []
            with self._lock:
                self.sweep_symbols.pop(code, None)
                self.sweep_opt_symbols.pop(code, None)
                if picked:
                    self.sweep_symbols[code] = picked
                if opts:
                    self.sweep_opt_symbols[code] = opts
                self._sweep_prune()
                for symbol in picked + opts:
                    if symbol in self.markets:
                        continue
                    if symbol not in self.sweep_books:
                        self.sweep_books[symbol] = {"book": SweepBook(symbol, code), "quote": quotes[symbol], "last_dt": None,
                                                    "opt": symbol in opts}
                self._sweep_rerank(code)             # 已经有今天的成交（如日盘前有夜盘）就马上按今天的挑
        elif self._opt_by_code and enabled:            # 不在品种目录里的期权品种（如中金所 IO / MO / HO）
            code = next(iter(self._opt_by_code))
            try:
                opts = self._pick_options_top(api, self._opt_by_code.pop(code), code)
                quotes = {s: api.get_quote(s) for s in opts}
            except Exception as error:
                self.sweep_error, opts = f"{code} 期权：{error}", []
            with self._lock:
                if opts:
                    self.sweep_opt_symbols[code] = opts
                for symbol in opts:
                    if symbol in self.markets:
                        continue
                    if symbol not in self.sweep_books:
                        self.sweep_books[symbol] = {"book": SweepBook(symbol, code), "quote": quotes[symbol],
                                                    "last_dt": None, "opt": True}
                self._sweep_rerank(code)
        elif self._repick_todo:                       # 开盘 10 分钟后：按今天的成交量、涨跌、增减仓重挑（只用已订阅的候选，不查网络）
            with self._lock:
                self._sweep_rerank(self._repick_todo.pop(0))
        self._sweep_judge()

    @staticmethod
    def _range_ticks(high, low, tick):
        if all(finite(v) and v > 0 for v in (high, low, tick)) and high >= low:
            return round((high - low) / tick)
        return None

    def _sweep_judge(self) -> None:
        """判一遍所有在看合约的新快照。"""
        with self._lock:
            active = {}
            for tracked in self.sweep_lives.values():
                if tracked['life'].final is None or tracked['life'].tail_open:
                    active.setdefault(tracked['symbol'], []).append(tracked)
            for symbol, item in self.sweep_books.items():
                if symbol in self.markets and not active.get(symbol):
                    continue  # 普通监控已接管，不再做第二份快照判断
                quote = item["quote"]
                if not quote.datetime or quote.datetime == item["last_dt"]:
                    continue
                item["last_dt"] = quote.datetime
                ts = quote_ts_ns(quote.datetime)
                if ts is None:
                    continue
                code = item["book"].code
                rule = self._rule_of(symbol, code)
                thr = rule["lots"] if rule else int(self.sweep_cfg["opt_lots"]) if item.get("opt") else self._sweep_thr(code)
                vol_on = rule["vol"] if rule else self._sweep_vol_on(code)
                volume = int(quote.volume) if finite(quote.volume) else None
                price = float(quote.last_price) if finite(quote.last_price) else None
                silent = code in self.sweep_cfg["silent"]
                tick = float(quote.price_tick) if finite(getattr(quote, "price_tick", None)) else 0
                at_limit = price is not None and tick > 0 and any(
                    finite(lim) and abs(price - float(lim)) < tick / 2
                    for lim in (getattr(quote, "upper_limit", None), getattr(quote, "lower_limit", None)))
                floor = math.ceil(volume * self.sweep_cfg["vol_ratio"]) if volume and vol_on else None
                common = median(item["book"].common_peaks())
                threshold_ready = not self.sweep_cfg["recent_rule"] or len(item["book"].common_peaks()) >= 30
                if self.sweep_cfg["recent_rule"] and common is not None:
                    thr = max(thr, math.ceil(common * self.sweep_cfg["recent_mult"]))
                if floor is not None:
                    thr = max(thr, floor)
                bids, asks = self._levels(quote, "bid"), self._levels(quote, "ask")
                frame = (ts // 1_000_000, bids, asks, price, "quote")
                prev = item["book"].prev
                trades = []
                if prev and volume is not None and prev[0] is not None and volume > prev[0] and price is not None:
                    side, _ = infer_side(price, prev[1], prev[2], prev[3])
                    trades = [(frame[0], price, volume - prev[0], side)]
                series = item.get("series")
                if series is not None:
                    valid = series[series["datetime"] > 0]
                    rows = list(valid.itertuples(index=False))
                    tick_trades = []
                    previous = None
                    for row in rows:
                        if previous is not None and int(row.datetime) // 1_000_000 > item.get("life_ms", frame[0]):
                            t = normalize_transition(symbol, row, previous_volume=int(previous.volume),
                                                     previous_price=float(previous.last_price),
                                                     previous_bid=float(previous.bid_price1), previous_ask=float(previous.ask_price1))
                            if t and t.timestamp_ns <= ts:
                                tick_trades.append((t.timestamp_ns // 1_000_000, t.price, t.size, t.side))
                        previous = row
                    if rows and int(rows[-1].datetime) >= ts:
                        trades = tick_trades
                item["life_ms"] = frame[0]
                for tracked in active.get(symbol, []):
                    tracked["life"].step(frame, trades)
                    tracked["last_ms"] = frame[0]
                    if tracked["life"].final is None and frame[0] - tracked["life"].first_ms > 7200_000:
                        tracked["life"]._end("expired", frame[0], "跟踪超过2小时", tracked["price"])
                for ev in item["book"].update(ts, bids, asks, volume, price, thr if threshold_ready else 0):
                    if symbol in self.markets or self._is_muted(symbol, code):
                        continue
                    if (ev["kind"] == "trade" and not SWEEP_TRADES) or at_limit:   # 涨跌停也不报
                        continue          # 全市场只报挂单（成交在盘口里不留痕，和挂单同色容易混；判断仍保留，开关见 SWEEP_TRADES）
                    if any(e["side"] == ev["side"] and e["price"] == ev["price"]
                           and e["life"].final is None for e in active.get(symbol, [])):
                        continue
                    wid = next(self._wall_ids)
                    wall = {"first_ts": ts, "side": ev["side"], "price": ev["price"], "size": ev["size"]}
                    self.sweep_lives[wid] = {"symbol": symbol, "side": ev["side"], "price": ev["price"],
                                             "size": ev["size"], "last_ms": frame[0],
                                             "life": WallLife(wall, frame, tick or 1, self.wall_params, thr)}
                    self.sweep_lives[wid]["comparison"] = {"first_ms": frame[0], "alert_ms": frame[0],
                                                          "life": self.sweep_lives[wid]["life"]}
                    if price is not None:
                        hist = self._sweep_px.setdefault(symbol, deque())
                        if not hist or hist[-1][0] < frame[0]:
                            hist.append((frame[0], price))
                    vol_low = floor is not None and ev["size"] < floor
                    self._push({"type": "sweep", "sweep_kind": ev["kind"], "symbol": symbol, "price": ev["price"],
                                "wall_id": wid, "range_ticks": self._range_ticks(getattr(quote, "highest", None), getattr(quote, "lowest", None), tick),
                                "size": ev["size"], "side": ev["side"], "threshold": thr, "time": stamp(ts),
                                "ts_ms": ts // 1_000_000, "notify": not silent and not vol_low, "silent": silent,
                                "volume": volume, "vol_floor": floor, "vol_low": vol_low,
                                "rule": rule["target"] if rule else None,
                                "level": 2, "stage": "appear", "tags": []})
            for wid in [wid for wid, e in self.sweep_lives.items()
                        if e["life"].final is not None and not e["life"].tail_open
                        and time.time() * 1000 - e["life"].end_ms > 7200_000]:
                del self.sweep_lives[wid]

    def _sweep_history_views(self):
        out = {}
        for wid, e in self.sweep_lives.items():
            life = e["life"]
            code = self._canon_code((re.match(r"[A-Za-z]+", e["symbol"].split(".")[-1]) or [""])[0])
            market = SimpleNamespace(symbol=e["symbol"], product=code, tick=life.tick,
                                     px_hist=self._sweep_px.get(e["symbol"], []), last_ts=e["last_ms"] * 1_000_000,
                                     lives=SimpleNamespace(event_of=lambda _, e=e: e.get("comparison")))
            out[wid] = {"id": wid, "symbol": e["symbol"], "side": e["side"], "price": e["price"],
                        "main_cmp": self._main_compare(market, wid),
                        "size": life.size, "status": life.final or "holding", "life": life.status,
                        "held_sec": max(0, (life.end_ms or e["last_ms"]) - life.first_ms) // 1000,
                        "life_tot": {**life.ledger, "disp": life.disp, "move": life.move_ticks,
                                     "melt": life.melt, "first_ms": life.first_ms,
                                     "end_ms": life.end_ms, "tail": life.tail_open,
                                     "zone": {k: life.tot['zone_' + k] for k in ('add', 'cancel', 'eat')},
                                     "timeline": list(life.timeline)}}
        return out

    # ---------- 线程与命令 ----------
    def start(self) -> None:
        self._thread = threading.Thread(target=self._run, name="large-order-tqsdk", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()

    def request(self, action: str, timeout: float = 60, **payload) -> dict:
        response: queue.Queue = queue.Queue(maxsize=1)
        self._commands.put((action, payload, response))
        try:
            return response.get(timeout=timeout)
        except queue.Empty:
            return {"ok": False, "error": f"{action} 超时"}

    def _run(self) -> None:
        from dotenv import load_dotenv
        from tqsdk import TqApi, TqAuth

        load_dotenv(ENV_PATH, override=False)
        username, password = os.environ.get("TQSDK_USERNAME", "").strip(), os.environ.get("TQSDK_PASSWORD", "")
        if not username or not password:
            self.error = "缺少 TQSDK_USERNAME / TQSDK_PASSWORD（.env）"
            return
        # 登录失败或中途断线时不退出，等一会儿重新登录（如启动那一刻网络还没通）
        retry_sec = 5
        while not self._stop.is_set():
            self._session(TqApi, TqAuth, username, password)
            if self._stop.is_set():
                break
            self.error = f"{self.error}（{retry_sec} 秒后重连）"
            self._stop.wait(retry_sec)
            retry_sec = min(retry_sec * 2, 60)

    def _session(self, TqApi, TqAuth, username: str, password: str) -> None:
        api = None
        try:
            api = TqApi(auth=TqAuth(username, password), disable_print=True)
            self._live_api = api
            # 重连时旧连接的行情对象已失效：清掉合约，按断线前开启的品种重新订阅
            with self._lock:
                if self.products:
                    self.enabled_saved = self._products_saved()
                self.products.clear()
                self.markets.clear()
                self.sweep_books.clear()
                self.sweep_symbols.clear()
                self.sweep_opt_symbols.clear()
                self._opt_cand.clear()            # 重连后旧的行情对象失效，候选重新订阅
                self._fut_cand.clear()
                self._cand_quotes.clear()
                self._window_quotes.clear()
                self._window_quote_values_cache.clear()
                self._window_quote_pending.clear()
                self._window_quote_requested.clear()
                self._quote_todo.clear()
                self._market_todo.clear()
                self._option_quote_todo.clear()
                self._sweep_day = None
            self.connected = True
            self.error = ""
            self._restore_todo = deque([] if self.monitor_paused else sorted(self.enabled_saved, key=lambda item: not bool(item.get("symbols"))))
            while not self._stop.is_set():
                self.delivery.refresh()
                self._drain(api)
                api.wait_update(deadline=time.time() + 0.2)
                self._process()
                self._drain_subscriptions(api)
                self._step_window_quotes(api)
                if self._restore_todo:
                    item = self._restore_todo.popleft()
                    try:
                        result = self._enable(api, item["exchange"], item["code"], item.get("symbols") or None)
                        if result.get("ok") and item.get("options"):
                            self._enable(api, item["exchange"], item["code"], item["options"])
                    except Exception as error:
                        self.error = f"恢复 {item.get('code')} 失败：{error}"
                # 全市场由独立趋势服务处理，旧设置保留供历史记录读取。
                today = datetime.now(BEIJING).date()
                if self._trading_day_check != today and not self._restore_todo:
                    self._trading_day_check = today
                    try:
                        calendar = api.get_trading_calendar(today - timedelta(days=14), date(today.year, 12, 31))
                        self._trading_days = [row.date.date().isoformat() for row in calendar.itertuples(index=False) if row.trading]
                    except Exception:
                        self._trading_days = []  # 缺少已发布的节假日日历时不猜交割日
                if self._release_requested and (self.monitor_paused or (not self._has_active_alerts() and not in_trading_hours())):
                    # 天勤无退订：重连才能真正释放停用的订阅。只在不交易的时候做（午休、收盘后、夜盘后），
                    # 盘中取消只停止处理，不再每次都断开重连（重连要重新登录、重新订阅全部，取消一个合约会卡几十秒）
                    self.enabled_saved = self._products_saved()
                    self._release_requested = False
                    self.products.clear()
                    return
                if self.flow.on:
                    with self._lock:
                        self._flow_thresholds()
                        self.flow.flush()
                if time.time() - self._saved_at > DAY_REF_SAVE_SEC:
                    self._saved_at = time.time()
                    with self._lock:
                        self.thresholds.save()
                        if self._calendar_dirty:
                            write_json(self.settings_path.parent / "contract_calendar.json", {s: vars(q) for s, q in self._contract_meta.items()})
                            self._calendar_dirty = False
        except Exception as error:
            self.error = str(error)
        finally:
            self._live_api = None
            self.connected = False
            with self._lock:
                self.thresholds.save()
                if self.flow.on:
                    self.flow.fh.flush()
            if api is not None:
                try:
                    api.close()
                except Exception:
                    pass

    def _drain(self, api) -> None:
        while True:
            try:
                action, payload, response = self._commands.get_nowait()
            except queue.Empty:
                return
            try:
                if action == "pause":
                    result = self._set_monitor_paused(bool(payload["paused"]))
                elif action == "enable":
                    result = self._enable(api, payload["exchange"], payload["code"], payload.get("symbols"))
                elif action == "watch":
                    result = self._watch(api, payload["symbol"])
                elif action == "muted":
                    result = self._apply_muted(api, payload.get("muted"))
                elif action == "disable":
                    result = self._disable(payload["code"], payload.get("symbol"))
                else:
                    result = {"ok": False, "error": "unknown action"}
            except Exception as error:
                result = {"ok": False, "error": str(error)}
            response.put(result)
            return  # 每轮处理一项命令，随后先读取已有合约行情。

    # ---------- 品种 ----------
    def _has_active_alerts(self):
        if any(e['life'].final is None or e['life'].tail_open for e in self.sweep_lives.values()):
            return True
        return any(ev.get('alert_ms') is not None and (ev['life'].final is None or ev['life'].tail_open)
                   for m in self.markets.values() if m.lives for ev in m.lives.events.values())

    def _enable(self, api, exchange: str, code: str, symbols: list | None = None) -> dict:
        """开启品种监控。symbols 给了 = 只监控这几个合约（期货或期权都行），不开整个品种、不挑期权；
        之后再不带 symbols 开启同一品种 = 升级为整个品种。"""
        if self.monitor_paused:
            return {"ok": False, "error": "监控已关闭，请先恢复监控"}
        names = PRODUCTS.get(exchange, {}).get(code)
        if not names:
            return {"ok": False, "error": f"未知品种 {exchange}.{code}"}
        current = self.products.get(code)
        if symbols:
            for symbol in symbols:
                self.excluded.discard(symbol if "." in symbol else f"{exchange}.{symbol}")
            return self._enable_symbols(api, exchange, code, names[-1], symbols)
        if current is not None and not current.single:
            return {"ok": True, "already": True}
        futures = sorted(self._listing(api, "FUTURE", exchange, code))
        if not futures:
            return {"ok": False, "error": f"{code} 没有未到期期货"}
        product = Product(exchange, code, names[-1], futures=futures,
                          options=list(current.options) if current else [], option_stage="none")
        with self._lock:
            for symbol in futures:
                if symbol not in self.markets:
                    self._queue_market(api, symbol, code, "future")
            self.products[code] = product
            self._save()
        return {"ok": True, "futures": len(futures)}

    def _enable_symbols(self, api, exchange: str, code: str, name: str, symbols: list) -> dict:
        symbols = [s if "." in s else f"{exchange}.{s}" for s in symbols]
        found = {}
        now_s = time.time()
        for s in symbols:                        # 本机已经知道的合约（全市场 / 日历查过）：直接用，不再查天勤
            meta = self._contract_meta.get(s)
            cls, exp = getattr(meta, "ins_class", None), getattr(meta, "expire_datetime", None)
            if cls in ("FUTURE", "OPTION") and (not isinstance(exp, (int, float)) or exp <= 0 or exp > now_s) \
                    and s.split(".")[-1].lower().startswith(code.lower()):
                found[s] = "option" if cls == "OPTION" else "future"
        unknown = [s for s in symbols if s not in found]
        try:
            info = api.query_symbol_info(unknown) if unknown else None
        except Exception as error:
            return {"ok": False, "error": f"查询合约失败：{error}"}
        if info is not None:
            self._remember_contracts(info)
        for _, row in (info.iterrows() if info is not None else []):
            sym, cls = row.get("instrument_id"), str(row.get("ins_class"))
            if not sym or bool(row.get("expired")) or cls not in ("FUTURE", "OPTION"):
                continue
            if not sym.split(".")[-1].lower().startswith(code.lower()):
                continue                      # 不是这个品种的合约
            found[sym] = "option" if cls == "OPTION" else "future"
        missing = [s for s in symbols if s not in found]
        if missing:
            return {"ok": False, "error": f"找不到未到期合约：{'、'.join(s.split('.')[-1] for s in missing)}"}
        with self._lock:
            product = self.products.get(code) or Product(exchange, code, name, option_stage="single", single=True)
            for symbol, kind in found.items():
                target = product.options if kind == "option" else product.futures
                if symbol not in target:
                    target.append(symbol)
                if symbol not in self.markets:
                    self._queue_market(api, symbol, code, "future" if kind == "future" else "unknown")
            product.futures.sort()
            product.options.sort()
            self.products[code] = product
            self._save()
        return {"ok": True, "symbols": sorted(found)}

    def _set_monitor_paused(self, paused: bool) -> dict:
        with self._lock:
            if paused == self.monitor_paused:
                return {"ok": True, "paused": paused}
            if paused:
                self.enabled_saved = self._products_saved()
                self.monitor_paused = True
                self.products.clear()
                self.markets.clear()
                self._restore_todo.clear()
                self._market_todo.clear()
                self._option_quote_todo.clear()
                self._window_quote_pending.clear()
                self._window_quote_requested.clear()
                self._window_quotes.clear()
                self._window_quote_values_cache.clear()
                self._watching.clear()
                self._skipped.clear()
                self._release_requested = True
            else:
                self.monitor_paused = False
                self._restore_todo = deque(sorted(self.enabled_saved, key=lambda item: not bool(item.get("symbols"))))
            self._save()
            return {"ok": True, "paused": paused}

    def _disable(self, code: str, symbol: str | None = None) -> dict:
        """关闭品种监控；带 symbol = 只关这一个合约（只对单独开的合约有效，整个品种在监控时要关整个品种）。"""
        with self._lock:
            self._release_requested = True
            product = self.products.get(code)
            if symbol and product is not None:
                symbol = symbol if "." in symbol else f"{product.exchange}.{symbol}"
                self.excluded.add(symbol)
                self._market_todo = deque(row for row in self._market_todo if row[0] != symbol)
                if not product.single:
                    old = self.markets.pop(symbol, None)
                    self._skipped[symbol] = (code, old.kind if old else "unknown")
                    if symbol not in product.futures + product.options:
                        product.options.append(symbol)
                    self._sweep_prune()
                    self._save()
                    return {"ok": True}
                symbol = symbol if "." in symbol else f"{product.exchange}.{symbol}"
                for lst in (product.futures, product.options):
                    if symbol in lst:
                        lst.remove(symbol)
                self.markets.pop(symbol, None)
                if not product.futures and not product.options:
                    self.products.pop(code, None)
                self._save()
                return {"ok": True}
            product = self.products.pop(code, None)
            self._market_todo = deque(row for row in self._market_todo if row[1] != code)
            if product:
                for symbol in product.futures + product.options:
                    self.markets.pop(symbol, None)
            self._save()
        return {"ok": True}

    def window_quotes(self, symbols: list[str]) -> dict:
        """立即返回缓存，未订阅的合约交给行情线程逐个处理。"""
        with self._lock:
            if self.monitor_paused:
                return {"ok": True, "quotes": {}}
            for symbol in symbols:
                if isinstance(symbol, str) and "." in symbol and symbol not in self._window_quote_requested:
                    self._window_quote_requested.add(symbol)
                    self._window_quote_pending.append(symbol)
            values = {s: self._window_quote_values_cache[s] for s in symbols if s in self._window_quote_values_cache}
        return {"ok": True, "quotes": values}

    def _step_window_quotes(self, api) -> None:
        with self._lock:
            symbol = self._window_quote_pending.popleft() if self._window_quote_pending else None
        if symbol:
            try:
                self._window_quotes[symbol] = api.get_quote(symbol)
            except Exception:
                with self._lock:
                    self._window_quote_requested.discard(symbol)
        values = {}
        for symbol, quote in list(self._window_quotes.items()):
            try:
                price, tick = quote.last_price, quote.price_tick
                if finite(price) and float(price) > 0 and finite(tick) and float(tick) > 0:
                    values[symbol] = {"last": float(price), "tick": float(tick)}
            except Exception:
                continue
        with self._lock:
            self._window_quote_values_cache = values

    def _watch(self, api, symbol: str) -> dict:
        """页面要看但还没订阅的合约（如刷新后恢复的面板、掉出前 4 的期权）：按需补订阅。"""
        self._watching.discard(symbol)
        if self.monitor_paused:
            return {"ok": False, "error": "监控已关闭"}
        if symbol in self.markets:
            return {"ok": True}
        code = next((c for c in self.products if symbol.split(".")[1].startswith(c)), None)
        if code is None:
            return {"ok": False, "error": "品种未开启"}
        with self._lock:
            self._add_market(api, symbol, code, "unknown")
        return {"ok": True}

    @staticmethod
    def _mute_key(symbol: str) -> str:
        return symbol.split(".")[-1].replace("-", "").lower()

    def _is_muted(self, symbol: str, code: str | None = None) -> bool:
        """这个合约（或它的品种）被设成不提醒。"""
        if symbol in self.excluded:
            return True
        if not self.muted:
            return False
        code = code or (re.match(r"[A-Za-z]+", symbol.split(".")[-1]) or [""])[0]
        return self._mute_key(symbol) in self.muted or f"p:{code.lower()}" in self.muted

    def _apply_muted(self, api, muted: list) -> dict:
        """提醒条同步过来的不提醒名单：新不提醒的停止处理（天勤没有退订接口，断线重连后才真正不订阅），恢复的补订阅。"""
        with self._lock:
            new_muted = {str(x).lower() for x in (muted or [])}
            if new_muted - self.muted:
                self._release_requested = True
            self.muted = {str(x).lower() for x in (muted or [])}
            for symbol in [s for s, m in self.markets.items() if self._is_muted(s, m.product)]:
                m = self.markets.pop(symbol)
                self._skipped[symbol] = (m.product, m.kind)
            back = [(s, v) for s, v in self._skipped.items() if not self._is_muted(s, v[0])]
            for symbol, (code, kind) in back:
                del self._skipped[symbol]
                if code in self.products:
                    self._add_market(api, symbol, code, kind)
            for code in [c for c in self.sweep_symbols if f"p:{c.lower()}" in self.muted]:
                self.sweep_symbols.pop(code, None)
                self.sweep_opt_symbols.pop(code, None)
            self._sweep_prune()
            self._save()
        return {"ok": True, "skipped": len(self._skipped)}

    def _add_market(self, api, symbol: str, code: str, kind: str) -> None:
        if self._is_muted(symbol, code):        # 不提醒的：不订阅，记下来，恢复提醒时再补
            self._skipped[symbol] = (code, kind)
            return
        quote = api.get_quote(symbol)
        series = api.get_tick_serial(symbol, data_length=TICK_SERIES_LEN)
        self.markets[symbol] = Market(symbol, code, kind, quote, series, MarketState(symbol),
                                      WallTracker(symbol, lambda: next(self._wall_ids)),
                                      lives=LifeBook(symbol, self.wall_params))

    def _queue_market(self, api, symbol, code, kind):
        if api is not self._live_api:
            return self._add_market(api, symbol, code, kind)
        row = (symbol, code, kind)
        if row not in self._market_todo:
            self._market_todo.append(row)

    def _drain_subscriptions(self, api):
        if self._market_todo:
            symbol, code, kind = self._market_todo.popleft()
            product = self.products.get(code)
            if product and symbol in product.futures + product.options and symbol not in self.excluded and symbol not in self.markets:
                try:
                    self._add_market(api, symbol, code, kind)
                except Exception as exc:
                    self.error = f"订阅 {symbol} 失败：{exc}"
        batch = []
        while self._option_quote_todo and len(batch) < QUOTE_BATCH:     # 同样批量订阅
            code, symbol = self._option_quote_todo.popleft()
            product = self.products.get(code)
            if product and not product.single and not self._is_muted(symbol, code):
                batch.append((code, symbol))
        if batch:
            try:
                for (code, _), quote in zip(batch, api.get_quote_list([s for _, s in batch])):
                    self.products[code].option_quotes.append(quote)
            except Exception as exc:
                self.error = f"期权候选订阅失败：{exc}"

    def _pick_options(self, api) -> None:
        """在该品种全部未到期期权里（不限月份），看涨、看跌各取日成交最高的 OPTION_TOP_N 个，并定时重选。
        不按主力挑：近月临近交割时成交会转移到别的月份，按全品种日成交挑能自动跟上。"""
        now = time.time()
        for product in list(self.products.values()):
            if product.option_stage == "pending":
                loaded = [(self.markets[s].quote.volume, s) for s in product.futures
                          if s in self.markets and finite(self.markets[s].quote.volume)]
                if not loaded or (len(loaded) < len(product.futures) and now - product.created < 6):
                    continue
                product.main = max(loaded)[1]
                self._subscribe_all_options(api, product)
            elif product.option_stage in ("picking", "done") and now >= product.option_pick_at:
                loaded = [(self.markets[s].quote.volume, s) for s in product.futures
                          if s in self.markets and finite(self.markets[s].quote.volume)]
                if loaded:
                    product.main = max(loaded)[1]
                if now - product.options_listed_at > OPTION_RELIST_SEC:
                    self._subscribe_all_options(api, product)   # 定期刷新期权清单（新挂牌 / 已到期）
                    continue
                chosen = []
                for option_class, kind in (("CALL", "call"), ("PUT", "put")):
                    # 按日成交排；开盘前日成交都为 0 时，用持仓量作次序（持仓大的通常就是活跃合约）
                    candidates = sorted(((q.volume, q.open_interest if finite(q.open_interest) else 0, q.instrument_id)
                                         for q in product.option_quotes
                                         if q.option_class == option_class and finite(q.volume)), reverse=True)
                    chosen += [(f"{product.exchange}.{symbol}" if "." not in symbol else symbol, kind)
                               for _, _, symbol in candidates[:OPTION_TOP_N]]
                    product.option_rank[kind] = [{"symbol": sym, "volume": vol, "open_interest": oi}
                                                 for vol, oi, sym in candidates[:10]]
                product.option_rank["total"] = len(product.option_quotes)
                product.option_picked_at = now
                with self._lock:
                    if product.code in self.products:
                        for symbol, kind in chosen:
                            if symbol not in self.markets:
                                self._queue_market(api, symbol, product.code, kind)
                        # 掉出前 4 的期权从列表移除；行情对象保留，已打开的面板仍能看
                        product.options = [s for s, _ in chosen]
                product.option_stage = "done" if chosen else "none"
                product.option_pick_at = now + OPTION_REPICK_SEC

    def _subscribe_all_options(self, api, product: Product) -> None:
        symbols = []
        for future in product.futures:
            try:
                symbols += api.query_options(future, expired=False)
            except Exception as error:
                self.error = f"{future} 期权查询失败：{error}"
        product.options_listed_at = time.time()
        if not symbols:
            product.option_stage = "none"
            product.option_pick_at = time.time() + OPTION_RELIST_SEC
            return
        if api is self._live_api:
            product.option_quotes = []
            self._option_quote_todo.extend((product.code, s) for s in dict.fromkeys(symbols)
                                           if not self._is_muted(s, product.code))
        else:
            product.option_quotes = api.get_quote_list(symbols)
        product.option_pick_at = time.time() + OPTION_PICK_SEC
        product.option_stage = "picking"

    # ---------- 行情处理 ----------
    def _process(self) -> None:
        with self._lock:
            for market in list(self.markets.values()):
                quote = market.quote
                if not quote.datetime or quote.datetime == market.last_dt:
                    continue
                market.last_dt = quote.datetime
                ts = quote_ts_ns(quote.datetime)
                if ts is None:
                    continue
                self._on_snapshot(market, quote, ts)
            for market in list(self.markets.values()):
                self._on_ticks(market)
            self.outcomes.evaluate({s: m.last_ts for s, m in self.markets.items() if m.last_ts}, self._wall_info)

    def _on_ticks(self, market: Market) -> None:
        """逐行处理 Tick 序列中的新行（与 Backend_China_Futures 采集器相同的口径）。"""
        valid = market.series[market.series["datetime"] > 0]
        if not len(valid):
            return
        if market.last_id is None:                 # 首次：以最新一行为基线，不补历史
            row = valid.iloc[-1]
            market.last_id = int(row["id"])
            market.prev_volume = int(row["volume"]) if finite(row["volume"]) else None
            market.prev_price = float(row["last_price"]) if finite(row["last_price"]) else None
            market.prev_bid = float(row["bid_price1"]) if finite(row["bid_price1"]) else None
            market.prev_ask = float(row["ask_price1"]) if finite(row["ask_price1"]) else None
            market.last_row_ts = market.fed_ts = int(row["datetime"])
            return
        fresh = valid[valid["id"] > market.last_id]
        for row in fresh.itertuples(index=False):
            row_ts = int(row.datetime)
            if self.flow.on and row_ts // 1_000_000 not in market.flow_seen:
                self._flow_tick_book(market, row, row_ts)
            if market.last_row_ts is not None and row_ts > market.last_row_ts:
                gap = row_ts - market.last_row_ts
                market.row_gap = gap if market.row_gap is None else min(market.row_gap, gap)
            # 这一行在 quote 路径里还没判过：由 Tick 行判（合并快照、或 Tick 先到）
            fresh_judge = market.fed_ts is None or row_ts > market.fed_ts
            if market.prev_volume is not None:
                tick = normalize_transition(
                    market.symbol, row, previous_volume=market.prev_volume, previous_price=market.prev_price,
                    previous_bid=market.prev_bid, previous_ask=market.prev_ask, previous_side=market.prev_side)
                if tick:
                    self._on_trade(market, tick, judge=fresh_judge)
            if fresh_judge:
                market.fed_ts = row_ts
            market.last_row_ts = row_ts
            market.last_id = int(row.id)
            market.prev_volume = int(row.volume) if finite(row.volume) else market.prev_volume
            market.prev_price = float(row.last_price) if finite(row.last_price) else market.prev_price
            market.prev_bid = float(row.bid_price1) if finite(row.bid_price1) else None
            market.prev_ask = float(row.ask_price1) if finite(row.ask_price1) else None

    def _flow_tick_book(self, market: Market, row, row_ts: int) -> None:
        """逐帧记录补帧：quote 偶尔把几次快照合成一次（约 5%），被合并掉的那一刻用 Tick 行自带的 5 档补记（src = tick）。"""
        def levels(side):
            out = []
            for i in range(1, 6):
                p, v = getattr(row, f"{side}_price{i}", None), getattr(row, f"{side}_volume{i}", None)
                if finite(p) and finite(v) and float(v) > 0 and float(p) > 0:
                    out.append((float(p), int(v)))
            return out
        market.flow_seen.append(row_ts // 1_000_000)
        self.flow.write({"t": "book", "s": market.symbol, "ts": row_ts // 1_000_000, "b": levels("bid"), "a": levels("ask"),
                         "last": float(row.last_price) if finite(row.last_price) else None,
                         "vol": int(row.volume) if finite(row.volume) else None,
                         "oi": int(row.open_interest) if finite(getattr(row, "open_interest", None)) else None, "src": "tick"})

    def _monitor_threshold(self, market: Market, kind: str, automatic):
        """与监控面板共用设置，自动值未就绪时采用已有的固定值和成交量条件。"""
        now = time.monotonic()
        if now - getattr(self, "_overlay_read_at", 0) >= 1:
            self._overlay_read_at = now
            path = user_folder("windows_overlay") / "overlay_settings.json"
            try:
                self._overlay_config = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                self._overlay_config = {}
        config = getattr(self, "_overlay_config", {})
        key = market.symbol.split(".")[-1].replace("-", "").lower()
        option = bool(re.search(r"\d{3,4}[cp]\d+$", key))
        category = "option" if option else "future"
        code = re.match(r"[a-z]+", key).group()
        rule = dict(config.get("manual_default") or {})
        rule.update((config.get("wall_type_defaults") or {}).get(category) or {})
        rule.update((config.get("product_type_defaults") or {}).get(code, {}).get(category) or {})
        rule.update((config.get("manual") or {}).get(key) or {})
        candidates = []
        mode = rule.get(f"{kind}_mode", "auto")
        if mode in ("auto", "both") and isinstance(automatic, (int, float)) and math.isfinite(automatic) and automatic > 0:
            candidates.append(automatic * float(rule.get(f"{kind}_mult") or 1))
        fixed = rule.get(kind)
        if mode in ("manual", "both") and isinstance(fixed, (int, float)) and math.isfinite(fixed) and fixed > 0:
            candidates.append(fixed)
        ratio = config.get("vol_ratio", 0.005)
        if (rule.get(f"{kind}_vol") or mode == "volume") and isinstance(ratio, (int, float)) and ratio > 0 and getattr(market, "volume", 0) > 0:
            candidates.append(market.volume * ratio)
        return max(candidates, default=None)

    def _trade_monitor_day(self, market: Market, ts: int):
        automatic = self.thresholds.trade_threshold(market.symbol, ts)
        threshold = self._monitor_threshold(market, "trade", automatic[0] if automatic else None)
        return (threshold, automatic[1] if automatic else None) if threshold is not None else None

    def _on_trade(self, market: Market, tick, judge: bool = True) -> None:
        ts = tick.timestamp_ns
        if judge:
            data = {"timestamp_ns": ts, "size": tick.size, "price": tick.price, "side": tick.side,
                    "side_source": tick.side_source, "open_interest": tick.open_interest}
            alert = market.trade.process(data, self.trade_params, day=self._trade_monitor_day(market, ts))
            if market.trade.last_added:
                self.thresholds.add_trade(market.symbol, ts, tick.size)
            big = alert is not None
            if alert:
                self._push({"type": "trade", **alert})
        else:                                      # quote 路径已判过这一片：沿用结果，不重复提醒
            big = market.judged.pop(ts, False)
        market.prev_side = tick.side
        market.trades.append((ts, tick.price, tick.size, tick.side, big))  # 最后一项：是否大成交
        if self.flow.on:
            self.flow.write({"t": "trade", "s": market.symbol, "ts": ts // 1_000_000, "p": tick.price, "n": tick.size,
                             "side": tick.side, "big": big})
        while market.trades and market.trades[0][0] < ts - TRADE_KEEP_SEC * NS:
            market.trades.popleft()
        for key in [k for k in market.judged if k < ts]:   # 没等到对应 Tick 行的旧记录
            del market.judged[key]

    def _on_quote(self, market: Market, quote, ts: int) -> None:
        """quote 快速路径：日成交差分 + 上一个 quote 的买一卖一推断方向，比 Tick 序列早到（实测中位约 0.15–0.3 秒）。

        TqSdk 偶尔把几次 quote 更新合成一次（约 5%），这一片会是几行 Tick 之和。只有与上一个 quote 间隔小于
        Tick 行最小间隔 2 倍（中间不可能夹着别的快照）、且判定已覆盖到上一个 quote 时，这一片才与 Tick 行完全等价，
        当场判大成交；否则只先显示，判定留给随后到的 Tick 行。
        """
        volume = int(quote.volume) if finite(quote.volume) else None
        price = float(quote.last_price) if finite(quote.last_price) else None
        bid = float(quote.bid_price1) if finite(quote.bid_price1) else None
        ask = float(quote.ask_price1) if finite(quote.ask_price1) else None
        prev, prev_ts = market.q_prev, market.q_ts
        if volume is None:
            return
        market.q_prev, market.q_ts = (volume, price, bid, ask), ts
        if prev is None or price is None or ts <= prev_ts:
            return
        single = (market.row_gap is not None and market.fed_ts is not None
                  and prev_ts <= market.fed_ts < ts and ts - prev_ts < 2 * market.row_gap)
        size = volume - prev[0]
        if size <= 0:                              # 无成交，或换交易日日成交归零
            if single and size == 0:
                market.fed_ts = ts
            return
        side, source = infer_side(price, prev[1], prev[2], prev[3], market.q_side)
        market.q_side = side
        big = False
        if single:
            alert = market.trade.process({
                "timestamp_ns": ts, "size": size, "price": price, "side": side, "side_source": source,
                "open_interest": int(quote.open_interest) if finite(quote.open_interest) else None,
            }, self.trade_params, day=self._trade_monitor_day(market, ts))
            if market.trade.last_added:
                self.thresholds.add_trade(market.symbol, ts, size)
            market.fed_ts = ts
            big = market.judged[ts] = alert is not None
            if alert:
                self._push({"type": "trade", **alert})
        market.fast.append((ts, price, size, side, big))
        while market.fast and market.fast[0][0] < ts - FAST_KEEP_SEC * NS:
            market.fast.popleft()

    def _with_outcome(self, market: Market, view: dict) -> dict:
        """撤走 / 被吃的挂单：用逐笔成交算实际撤了多少、被吃了多少。
        期间成交 = 该价位在“最后一次看到它”到“发现它没了”之间的成交量；
        撤单量 = 最后看到的挂单量 − 结束时该价位剩余 − 期间成交；被吃量 = 期间成交（不超过挂单量）。"""
        if view.get("status") not in ("pulled", "eaten") or not view.get("end_ms"):
            return view
        lo, hi = view["last_seen_ms"] * 1_000_000, view["end_ms"] * 1_000_000
        traded = sum(size for ts, price, size, *_ in itertools.chain(market.trades, self._pending(market))
                     if price == view["price"] and lo < ts <= hi)
        remain = view.get("remain") or 0
        view["traded"] = min(traded, view["size"])
        view["cancelled"] = max(0, view["size"] - remain - traded)
        return view

    def _pending(self, market: Market) -> list:
        """quote 已到、Tick 行还没到的成交（显示用；Tick 行到了就以 Tick 为准）。"""
        cut = market.last_row_ts or 0
        return [t for t in market.fast if t[0] > cut]

    def _levels(self, quote, side: str) -> list:
        out = []
        for level in range(1, 6):
            price, size = getattr(quote, f"{side}_price{level}", None), getattr(quote, f"{side}_volume{level}", None)
            if finite(price) and finite(size) and float(size) > 0 and float(price) > 0:
                out.append((float(price), int(size)))
        return out

    def _on_snapshot(self, market: Market, quote, ts: int) -> None:
        if market.kind == "unknown":
            option_class = str(getattr(quote, "option_class", "") or "")
            market.kind = {"CALL": "call", "PUT": "put"}.get(option_class, "future")
        if not market.name:
            market.name = str(quote.instrument_name or market.symbol.split(".")[1])
            market.tick = float(quote.price_tick) if finite(quote.price_tick) else 1.0
        if finite(quote.upper_limit) and float(quote.upper_limit) > 0:
            market.upper_limit = float(quote.upper_limit)
        if finite(quote.lower_limit) and float(quote.lower_limit) > 0:
            market.lower_limit = float(quote.lower_limit)
        if finite(quote.highest) and float(quote.highest) > 0:
            market.day_high = float(quote.highest)
        if finite(quote.lowest) and float(quote.lowest) > 0:
            market.day_low = float(quote.lowest)
        bids, asks = self._levels(quote, "bid"), self._levels(quote, "ask")
        price = float(quote.last_price) if finite(quote.last_price) else None
        market.bids, market.asks, market.last_price, market.last_ts = bids, asks, price, ts
        if price is not None:
            market.px_hist.append((ts // 1_000_000, price))
            while market.px_hist and market.px_hist[0][0] < ts // 1_000_000 - PX_KEEP_SEC * 1000:
                market.px_hist.popleft()
        if bids and asks:
            self.outcomes.on_book(market.symbol, ts, bids[0][0], asks[0][0], market.tick)
        if self.flow.on:
            market.flow_seen.append(ts // 1_000_000)
            self.flow.write({"t": "book", "s": market.symbol, "ts": ts // 1_000_000, "b": bids, "a": asks, "last": price,
                             "vol": int(quote.volume) if finite(quote.volume) else None,
                             "oi": int(quote.open_interest) if finite(quote.open_interest) else None})
        if finite(quote.volume):
            market.volume = int(quote.volume)          # 日成交
        self._on_quote(market, quote, ts)              # 成交先按 quote 差分显示，Tick 序列随后校对

        wall_thr = self._monitor_threshold(market, "wall", self.thresholds.wall_threshold(market.symbol, ts))
        if market.lives is None:
            market.lives = LifeBook(market.symbol, self.wall_params)
        book, ts_ms = market.lives, ts // 1_000_000
        frame = (ts_ms, bids, asks, price, "quote")
        # 先推进已有事件（移位要在新单判出生之前认出来），再让 WallTracker 判新单，新单并进已有事件或建新事件
        book.step(frame, self._life_trades(market, ts_ms))
        market.life_prev_ms = ts_ms
        events = market.walls.update(ts, bids, asks, price, self.wall_params, market.tick, threshold=wall_thr,
                                     claim=book.claim if wall_thr is not None else None)
        if wall_thr is not None:
            book.after_update(market.walls, market.tick)
        for peak in market.walls.pop_peaks():
            self.thresholds.add_wall_peak(market.symbol, ts, peak)
        self._record_walls(market, ts)
        self._check_eaten(market, ts)
        at_limit = self._at_limit(market)          # 停在涨跌停价：大挂单 / 大成交都不提醒（价格离开后恢复）
        for stage, wall in events:
            if at_limit:
                continue
            ev = book.on_alert(wall, ts_ms)
            if ev is None:                             # 同一个事件已经提醒过（同价重建的单）：不重复提醒
                continue
            self._push_wall(market, wall, stage, wall_thr, ts, ev["id"])
        promotions, logs = book.pop()
        for ev, size in promotions:                    # 补弹：滑入的单挂住 2 秒、对面没有能平衡的单
            if at_limit:
                continue
            wall = next((w for w in market.walls.active.values() if w["id"] == ev["id"]), None)
            self._push_wall(market, wall or {"id": ev["id"], "first_ts": ev["first_ms"] * 1_000_000,
                                             "price": ev["price"], "side": ev["side"], "median": wall_thr or 1},
                            "promote", wall_thr, ts, ev["id"], size=size)
            if self.recorder.on:
                self.recorder.write({"ev": "wall_judge", "symbol": market.symbol, "ts_ms": ts_ms, "wall_id": ev["id"],
                                     "side": ev["side"], "price": ev["price"], "size": size, "result": "滑入→提醒",
                                     "threshold": round(wall_thr or 0)})
        if self.recorder.on:
            for ev, (t_ms, text, at) in logs:
                self.recorder.write({"ev": "wall_life", "symbol": market.symbol, "ts_ms": t_ms, "wall_id": ev["id"],
                                     "side": ev["side"], "price": at, "text": text})

    def _push_wall(self, market: Market, wall: dict, stage: str, wall_thr, ts: int, life_id, size=None) -> None:
        if any(e['symbol'] == market.symbol and e['side'] == wall['side'] and e['price'] == wall['price']
               and e['life'].final is None for e in self.sweep_lives.values()):
            return  # 接管时原来的全市场事件继续，不产生第二条提醒
        view = WallTracker.view({"size": size or wall.get("size", 0), "peak": 0, "end_ts": None, "last_ts": ts,
                                 "status": "holding", "symbol": market.symbol, **wall,
                                 **({"size": size} if size else {})}, ts)
        self._push({
            "type": "wall", "stage": stage, "wall_id": wall["id"], "life_id": life_id, "symbol": market.symbol,
            "ts_ms": ts // 1_000_000, "time": stamp(wall["first_ts"]), "price": wall["price"],
            "size": view["size"], "side": wall["side"], "reference": round(wall["median"], 1),
            "ratio": view["ratio"], "level": 2, "notify": True, "tags": [],   # 当日门槛模式只有一个级别：出现即提醒
            "threshold": round(wall_thr) if wall_thr is not None else None,
            # 提醒那一刻两侧的对比：本侧 / 对面 5 档总量、对面单笔最大
            "own_total": view.get("own_total"), "opp_total": view.get("opp_total"), "opp_max": view.get("opp_max"),
        })

    def _life_trades(self, market: Market, ts_ms: int) -> list:
        """上一帧到这一帧之间的逐笔成交（毫秒，按时间排好）：Tick 行已到的用 Tick 行，没到的用 quote 差分（实时近似）。"""
        lo = market.life_prev_ms if market.life_prev_ms is not None else ts_ms
        out = []
        for t in reversed(market.trades):
            if t[0] // 1_000_000 <= lo:
                break
            out.append((t[0] // 1_000_000, t[1], t[2], t[3]))
        out.reverse()
        out += [(t[0] // 1_000_000, t[1], t[2], t[3]) for t in self._pending(market) if lo < t[0] // 1_000_000 <= ts_ms]
        return [t for t in out if t[0] <= ts_ms]

    def _check_eaten(self, market: Market, ts: int) -> None:
        """大挂单被吃也算大成交：吃掉的量 = 这个价位在挂单存在期间的成交（最多到挂单峰值），达到当时的大成交门槛就提醒。
        方向是吃单方（吃买挂单 = 主动卖）。这期间这个价位已有单片大成交提醒过的不重复。"""
        for wall in market.walls.ended:
            if wall["status"] != "eaten" or wall.get("eat_checked") or ts - wall["end_ts"] < EAT_WAIT_SEC * NS:
                continue
            wall["eat_checked"] = True
            lo, hi = wall["first_ts"], wall["end_ts"] + EAT_WAIT_SEC * NS
            rows = [t for t in market.trades if t[1] == wall["price"] and lo <= t[0] <= hi]
            if any(t[4] for t in rows):
                continue
            eaten = min(sum(t[2] for t in rows), wall["peak"])
            threshold, r = self.thresholds.trade_threshold(market.symbol, wall["end_ts"])
            self.recorder.write({"ev": "eaten_check", "symbol": market.symbol, "wall_id": wall["id"], "side": wall["side"],
                                 "price": wall["price"], "peak": wall["peak"], "eaten": eaten, "threshold": round(threshold),
                                 "result": "提醒" if eaten >= threshold else "不够门槛"})
            if eaten < threshold:
                continue
            reference = r or threshold
            self._push({
                "type": "trade", "symbol": market.symbol, "ts_ms": wall["end_ts"] // 1_000_000, "time": stamp(wall["end_ts"]),
                "price": wall["price"], "size": eaten, "side": "sell" if wall["side"] == "bid" else "buy",
                "side_source": "eaten_wall", "reference": round(reference, 1), "ratio": round(eaten / max(reference, 1), 2),
                "samples": len(self.thresholds.ref(market.symbol, ts).trade_all), "d_oi": None, "position": "",
                "tags": [], "via": "吃挂单", "wall_id": wall["id"], "level": 2, "notify": True, "threshold": round(threshold),
            })

    def _at_limit(self, market) -> bool:
        """最新价停在涨停价或跌停价上。"""
        p, tick = market.last_price, market.tick or 1.0
        return p is not None and any(lim is not None and abs(p - lim) < tick / 2
                                     for lim in (market.upper_limit, market.lower_limit))

    def _main_of(self, market) -> str | None:
        """这个合约所在品种的主力：日成交最大的期货（品种只单独开了几个合约时，在开着的期货里挑）。"""
        product = self.products.get(market.product)
        if product is None:
            candidates = self._fut_cand.get(market.product) or self.sweep_symbols.get(market.product, [])
            vols = [(float(q.volume), s) for s in candidates if (q := self._cand_quotes.get(s)) is not None and finite(q.volume)]
            return max(vols)[1] if vols else None
        if product.main and product.main in self.markets:
            return product.main
        vols = [(self.markets[s].volume, s) for s in product.futures if s in self.markets]
        return max(vols)[1] if vols else None

    @staticmethod
    def _px_at(hist, t_ms):
        """t 时刻（含）之前最后一个价；没有返回 None。"""
        out = None
        for ts, p in hist:
            if ts > t_ms:
                break
            out = p
        return out

    def _main_compare(self, market, wall_id):
        """和主力对比（只看出现 → 被吃 / 撤单 / 移位这一段，不算争夺）：
        这一段里主力最大往上 / 往下走了几格；出现后前 5 秒、这一段结束前 5 秒，主力和这个合约各走了几格。
        这一段结束后算一次就固定下来。合约本身就是主力时不比。"""
        ev = market.lives.event_of(wall_id) if market.lives else None
        if ev is None or ev["alert_ms"] is None:
            return None
        main = self._main_of(market)
        if not main or main == market.symbol:
            return None
        if ev.get("main_cmp") is not None:
            return ev["main_cmp"]
        mm = self.markets.get(main)
        if mm is None:
            q = self._cand_quotes.get(main)
            if q is None:
                return None
            mm = SimpleNamespace(tick=float(q.price_tick) if finite(getattr(q, 'price_tick', None)) else 1,
                                 px_hist=self._sweep_px.get(main, []))
        life, now = ev["life"], market.last_ts // 1_000_000
        t0, t1 = ev["first_ms"], life.stage_end_ms or now
        mt, st = mm.tick or 1.0, market.tick or 1.0
        p0 = self._px_at(mm.px_hist, t0)
        path = [p for ts, p in mm.px_hist if t0 <= ts <= t1]
        if p0 is None and path:
            p0 = path[0]

        def move(hist, tick, a, b):
            """a→b 这 5 秒内最大的一下（相对 a 时刻的价格，取离得最远的那个，保留方向；上下都走过取绝对值大的）。"""
            pa = self._px_at(hist, a)
            if pa is None:
                return None
            moves = [(p - pa) / tick for ts, p in hist if a < ts <= b] or [0.0]
            return round(max(moves, key=abs))

        first5 = [move(mm.px_hist, mt, t0, t0 + 5000), move(market.px_hist, st, t0, t0 + 5000)] if now >= t0 + 5000 else None
        last5 = [move(mm.px_hist, mt, t1 - 5000, t1), move(market.px_hist, st, t1 - 5000, t1)]
        out = {"main": main.split(".")[-1], "up": round((max(path) - p0) / mt) if path and p0 is not None else None,
               "down": round((min(path) - p0) / mt) if path and p0 is not None else None,
               "first5": first5, "last5": last5, "done": life.stage_end_ms is not None}
        if out["done"]:
            ev["main_cmp"] = out
        return out

    def _push(self, alert: dict) -> None:
        if alert["type"] in ("trade", "wall") and (m := self.markets.get(alert["symbol"])) is not None and self._at_limit(m):
            return                                     # 涨跌停：不提醒、不进列表 / 历史
        alert["id"] = next(self._ids)
        alert.setdefault("replay", False)
        if alert["type"] in ("trade", "wall") and in_collect(alert["ts_ms"] * 1_000_000):
            # 早盘开盘 10 分钟只收集数据：照常记录、进列表，但不弹出、不进胜率（提醒条上手动门槛的合约自己决定提醒）
            alert["collecting"], alert["notify"] = True, False
        self.alerts.append(alert)
        if alert["type"] == "sweep":     # 全市场大单：不进胜率统计、不写调试记录
            return
        # 登记结果统计：大成交看 5 秒延续，大挂单看 20 秒守住（都从提醒那一刻的盘口算起）
        market = self.markets.get(alert["symbol"])
        t0 = alert["ts_ms"] * 1_000_000
        if alert.get("collecting"):
            pass
        elif alert["type"] == "trade":
            self.outcomes.add_trade(alert, t0)
        elif alert["type"] == "wall" and alert.get("stage") != "promote":   # 胜率口径暂不动：补弹不计入
            self.outcomes.add_wall(alert, t0)
        if self.recorder.on:
            self.recorder.write({"ev": "alert", **alert,
                                 "book": {"bids": market.bids, "asks": market.asks, "last": market.last_price} if market else None,
                                 "thresholds": self.thresholds.view(alert["symbol"], t0) if alert['type'] != 'sweep' else None})

    def _record_walls(self, market: Market, ts: int) -> None:
        """调试记录：大挂单的判定过程与结束（不记录时也要取走，免得越积越多）。"""
        judged, ended = market.walls.pop_logs()
        for row in judged if market.lives is not None else ():
            market.lives.on_judge(row)                 # 出生判定交给生命周期簿（滑入 = 开始补弹计时）
        if not self.recorder.on:
            return
        for row in judged:
            self.recorder.write({"ev": "wall_judge", "symbol": market.symbol, **row})
        for wall in ended:
            view = self._with_outcome(market, WallTracker.view(wall, ts))
            self.recorder.write({"ev": "wall_end", "symbol": market.symbol, "wall_id": wall["id"], "side": wall["side"],
                                 "price": wall["price"], "status": wall["status"], "peak": wall["peak"],
                                 "size": wall["size"], "remain": wall.get("remain"), "traded": view.get("traded"),
                                 "cancelled": view.get("cancelled"), "listed": wall.get("listed"),
                                 "first_ms": wall["first_ts"] // 1_000_000, "end_ms": (wall["end_ts"] or 0) // 1_000_000})

    def _flow_thresholds(self) -> None:
        """逐帧记录：每分钟记一次各合约当时的门槛（分析时知道每一刻的标准）。"""
        if time.time() - self._flow_thr_at < FLOW_THR_SEC:
            return
        self._flow_thr_at = time.time()
        for symbol, market in self.markets.items():
            if market.last_ts:
                self.flow.write({"t": "thr", "s": symbol, "ts": market.last_ts // 1_000_000,
                                 **self.thresholds.view(symbol, market.last_ts)})

    def _record_allowed(self, symbol: str) -> bool:
        """这个合约要不要写进记录：没勾选品种 = 全部；勾了只记这些品种（按合约所属品种判断）。"""
        if not self.record_codes:
            return True
        market = self.markets.get(symbol)
        return market is not None and self._canon_code(market.product) in self.record_codes

    def recording_status(self) -> dict:
        return {**self.recorder.status(), "flow": self.flow.status(), "codes": list(self.record_codes)}

    def set_record_codes(self, codes) -> dict:
        """右键“记录”按钮选品种：codes 为空 = 全部记录。记录中途修改立即生效，两份文件各写一行 scope 标记。"""
        with self._lock:
            picked = []
            for code in codes or []:
                code = self._canon_code(str(code).strip())
                if code and code not in picked:
                    picked.append(code)
            if picked != self.record_codes:
                self.record_codes = picked
                self._save()
                self.recorder.write({"ev": "scope", "codes": picked})
                self.flow.write({"t": "scope", "wall_time": time.strftime("%H:%M:%S"), "codes": picked})
            return self.recording_status()

    def set_recording(self, on: bool) -> dict:
        """同一个开关：事件记录（data/records/）与订单流逐帧记录（data/flow/）一起开、一起停。"""
        with self._lock:
            info = {"products": [p.code for p in self.products.values()], "symbols": sorted(self.markets),
                    "codes": list(self.record_codes)}
            if on:
                self.recorder.start(info)
                self.flow.start(info)
                self._flow_thr_at = 0.0
                self._flow_thresholds()
            else:
                self.recorder.stop(info)
                self.flow.stop(info)
            return self.recording_status()

    def _wall_info(self, wall_id) -> tuple[str | None, int | None]:
        """挂单当前状态与结束时刻（胜率结算用）。"""
        for market in self.markets.values():
            tracker = market.walls
            for wall in itertools.chain(tracker.active.values(), tracker.lost.values(), tracker.ended):
                if wall["id"] == wall_id:
                    return wall["status"], wall["end_ts"]
        return None, None

    # ---------- 查询 ----------
    def option_ranks(self) -> dict:
        with self._lock:
            return {p.code: {"stage": p.option_stage, "picked_ago_sec": round(time.time() - p.option_picked_at, 1)
                             if p.option_picked_at else None, "chosen": list(p.options), **p.option_rank}
                    for p in self.products.values()}

    def snapshot(self, after: int, symbols: list[str], lite: bool = False) -> dict:
        """lite：只给提醒和面板行情（页面高频轮询用）；品种树、挂单列表等较重的部分低频取。"""
        for symbol in ([] if self.monitor_paused else symbols):
            if symbol not in self.markets and symbol not in self._watching and "." in symbol:
                self._watching.add(symbol)
                self._commands.put(("watch", {"symbol": symbol}, queue.Queue(maxsize=1)))
        if lite:
            with self._lock:
                return {
                    "connected": self.connected, "error": self.error, "monitor_paused": self.monitor_paused, "recording": self.recording_status(),
                    "collecting": in_collect(time.time_ns()),
                    "alerts": [a for a in self.alerts if a["id"] > after],
                    "markets": {s: self.market(s) for s in symbols if s in self.markets},
                }
        with self._lock:
            now = time.time_ns()
            products = []
            for product in self.products.values():
                contracts = []
                for symbol in product.futures + product.options:
                    market = self.markets.get(symbol)
                    if not market:
                        if symbol in self._skipped:      # 不提醒、没订阅的：仍列出来，方便在提醒条上勾回来
                            contracts.append({"symbol": symbol, "name": symbol.split(".")[1], "excluded": True,
                                              "kind": self._skipped[symbol][1], "main": False})
                        continue
                    contracts.append({
                        "symbol": symbol, "name": market.name or symbol.split(".")[1], "kind": market.kind,
                        "tick_ready": market.last_id is not None,
                        "main": symbol == product.main, "last_price": market.last_price, "price_tick": market.tick,
                        "volume": market.volume, "range_ticks": self._range_ticks(market.day_high, market.day_low, market.tick),
                        **{k: v for k, v in self.thresholds.view(symbol, market.last_ts or now).items()
                           if k in ("trade_thr", "wall_thr", "trade_r", "wall_p99", "floor", "prev_day", "day")},   # prev_day：门槛样本接上的上一交易日
                        "walls": len(market.walls.active),
                        "alert_count": sum(1 for a in self.alerts if a["symbol"] == symbol),
                    })
                products.append({"code": product.code, "name": product.name, "exchange": product.exchange,
                                 "enabled": True, "single": product.single,
                                 "option_stage": product.option_stage, "contracts": contracts})
            walls = self._sweep_history_views()
            for market in self.markets.values():
                for view in market.walls.views(market.last_ts or now):
                    view["life"] = market.lives.status_of(view["id"]) if market.lives else None   # 生命周期状态：在 / 移 / 争夺 / 撤单 / 破位
                    view["life_tot"] = market.lives.totals_of(view["id"]) if market.lives else None   # 账、位移、移位格数
                    view["main_cmp"] = self._main_compare(market, view["id"])                       # 和主力的位移对比
                    walls[view["id"]] = self._with_outcome(market, view)
            return {
                "connected": self.connected, "error": self.error, "monitor_paused": self.monitor_paused, "params": dict(self.params),
                "collecting": in_collect(time.time_ns()),   # 早盘开盘 10 分钟只收集数据
                "products": products,
                "alerts": [a for a in self.alerts if a["id"] > after],
                "walls": walls,
                "markets": {s: self.market(s) for s in symbols if s in self.markets},
                # 胜率（按品种，期货 / 期权分开）：近 24 小时 / 全部；成交 = 5 秒延续，挂单 = 20 秒守住
                "winrates": {"recent": self.outcomes.summary(now // 1_000_000, True),
                             "all": self.outcomes.summary(now // 1_000_000, False)},
                "recording": self.recording_status(),
                "rule": {"trade_mult": TRADE_MULT, "floor_lots": FLOOR_LOTS},
                "sweep": self.sweep_view(),
                "outcomes": {a["id"]: o for a in list(self.alerts)[-500:]
                             if (o := self.outcomes.outcome_for(a["id"]))},
            }

    def market(self, symbol: str) -> dict:
        m = self.markets[symbol]
        reference, samples = m.trade.reference(self.trade_params)
        median = m.walls.median(self.wall_params)
        window_ns = self.trade_params.window_sec * NS
        volume: dict = {}
        pending = self._pending(m)
        for ts, price, size, side, big in itertools.chain(m.trades, pending):
            if ts < m.last_ts - window_ns:
                continue
            # 每个价位：总量按方向累计；达到大成交倍数的切片单独列出，其余算小单累计
            cell = volume.setdefault(price, {"buy": 0, "sell": 0, "unknown": 0, "bigs": []})
            cell[side if side in ("buy", "sell") else "unknown"] += size
            if big:
                cell["bigs"].append([size, side])
        since = m.last_ts // 1_000_000 - 30 * 60_000
        return {
            "symbol": symbol, "name": m.name, "kind": m.kind, "price_tick": m.tick,
            "depth": {"bids": m.bids, "asks": m.asks, "last_price": m.last_price, "timestamp_ms": m.last_ts // 1_000_000},
            "last_price": m.last_price, "reference": reference, "samples": samples,
            "day_volume": m.volume,
            "upper_limit": m.upper_limit, "lower_limit": m.lower_limit,
            "day_high": m.day_high, "day_low": m.day_low,
            "last_trade": ({"price": latest[1], "size": latest[2], "side": latest[3], "ts_ms": latest[0] // 1_000_000}
                           if (latest := (pending[-1] if pending else m.trades[-1] if m.trades else None)) else None),
            "level_median": median, "window_sec": self.trade_params.window_sec,
            "thresholds": self.thresholds.view(symbol, m.last_ts) if m.last_ts else None,
            "volume": [{"price": p, **v} for p, v in volume.items()],
            "big": [a for a in self.alerts if a["type"] == "trade" and a["symbol"] == symbol and a["ts_ms"] >= since],
            "walls": [WallTracker.view(w, m.last_ts) for w in m.walls.active.values()],
            # 价格标记、状态徽标都按生命周期（旧的 WallTracker.marks 不再用于页面）
            **dict(zip(("life_tags", "marks"), m.lives.view(m.last_ts // 1_000_000) if m.lives else ([], []))),
        }

