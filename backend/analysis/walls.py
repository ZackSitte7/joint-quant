"""大手数挂单跟踪：与最近 5 分钟“档位挂单量中位数”比倍数，并跟踪挂了多久、怎么结束。

纯逻辑模块。输入是一次盘口快照（买卖各最多 5 档；大商所、郑商所经 TqSdk 只有 1 档）。
结束状态：eaten 被吃（价格成交到/穿过该价）、pulled 撤走（仍在可见档位内但量掉下去）、
out 移出可见档位（看不见，不等于撤单）。移出的挂单记住位置：价格回到能看见该价位时，
若仍有大单则接着算（同一个挂单），没有了记为 pulled；价格被成交穿过记为 eaten；
离最新价超过 far_ticks 个最小变动价位记为 far（走远），不再标注。
双边对称：买卖两侧可见档位的挂单总量差不多（对面总量 ≥ symmetric_ratio × 本侧总量），多为做市双边报价，
不提醒；对面消失后“稳住”计时从那一刻重新开始。
"""
from __future__ import annotations

import bisect
from collections import deque
from dataclasses import dataclass

NS = 1_000_000_000


@dataclass
class WallParams:
    promote_hold_sec: float = 0.0  # 滑入大单可见累计多久后补提醒
    ratio: float = 8.0            # ≥ 档位中位数的倍数
    min_lots: int = 50            # 且 ≥ 绝对手数
    list_hold_sec: float = 5.0    # 挂满多久进列表
    notify_hold_sec: float = 30.0  # 挂满多久弹出
    instant_ratio: float = 20.0   # 达到该倍数不等稳住直接弹出
    symmetric_ratio: float = 0.5  # 对面 5 档总量 ≥ 本侧 5 档总量 × 该比例时视为双边对称，不提醒；0 = 不过滤
    symmetric_band: float = 0.05  # 缓冲：单边要升到 比例+0.05 才转双边，双边要降到 比例-0.05 才转单边，避免价格一动就来回切换
    window_sec: int = 300
    min_samples: int = 200        # 档位样本不足时不判定
    far_ticks: int = 20           # 移出的挂单离最新价超过多少个最小变动价位就不再标注
    max_spread_ticks: float = 10  # 买一卖一相差超过这么多个最小变动价位视为稀疏合约，不提醒；0 = 不过滤
    keep_ratio: float = 0.75      # 已在跟踪的大单，数量还有门槛的这个比例就继续算挂着（门槛附近来回抖不算结束）
    pull_grace_sec: float = 1.0   # 量掉下去后缓这么久才判撤走；期间回来就接着算（被吃、移出 5 档仍立即判定）
    eaten_mark_sec: float = 2.0   # 被吃后虚线蓝标只留够前端闪一下（页面每 0.5 秒取一次）
    keep_ended_sec: int = 1800    # 结束的挂单保留多久供查询
    # 以下只用于当日门槛模式（update 传入 threshold）
    imbalance_ratio: float = 2.0  # 本侧 5 档总量 ≥ 对面 × 该倍数，且挂单 ≥ 对面单档最大 × 该倍数才算失衡
    move_sec: float = 5.0         # 挪价：同方向大单消失后这么久内、
    move_ticks: int = 10          # 相差不超过这么多个价位、
    move_size_ratio: float = 0.2  # 手数相差不超过 20% 的新大单视为同一张单挪价，不重复提醒
    # 出生规则（2026-11-05 起按回放口径）。三个开关都设成旧值 = 2026-11-04 及以前的实盘规则（回放核对旧记录用）
    full_view: bool = True        # “上一帧看得到”= 上一帧买五到卖五整段价格（含买卖价差）；False = 只看本侧 5 档范围
    move_dedupe: bool = False     # 出生判定里的“挪价”（不重复提醒）；新规则改由生命周期里的“移位”处理
    restore_judge: bool = False   # 一直在视野里、没加量就达到门槛的单记为“恢复”不提醒；新规则照常判断


class WallTracker:
    def __init__(self, symbol: str, new_id):
        self.symbol = symbol
        self.new_id = new_id
        self.window: deque = deque()   # (ts, size)
        self.ordered: list = []
        self.active: dict = {}         # (side, price) -> wall dict
        self.ended: deque = deque()
        self.lost: dict = {}           # 移出可见档位、位置待复核的挂单
        self.last_ended: dict | None = None   # 最近一次结束（撤 / 吃 / 移出 / 走远）的已提醒挂单
        # 当日门槛模式用：挂单峰值（每个价位一次连续出现只计一次）、上一快照的可见范围与各价位量、最近消失的大单
        self.level_peaks: dict = {}
        self.finished_peaks: list = []
        self.prev_range: dict = {}
        self.prev_sizes: dict = {}
        self.prev_window = None              # 上一快照买五到卖五整段的价格范围（full_view 用）
        self.full_view = False               # 由 update 按参数设置
        self.recent_gone: deque = deque()   # (ts, side, price, size)
        # 调试记录用：判定过程、挂单结束（引擎每个快照取走，见 pop_logs）
        self.judge_log: list = []
        self.end_log: list = []

    def pop_logs(self) -> tuple[list, list]:
        judged, ended = self.judge_log, self.end_log
        self.judge_log, self.end_log = [], []
        return judged, ended

    def median(self, params: WallParams) -> float | None:
        n = len(self.ordered)
        if n < params.min_samples:
            return None
        return float(max(self.ordered[n // 2], 1))

    def _evict(self, ts: int, params: WallParams) -> None:
        while self.window and self.window[0][0] < ts - params.window_sec * NS:
            _, size = self.window.popleft()
            self.ordered.pop(bisect.bisect_left(self.ordered, size))
        while self.ended and (self.ended[0]["end_ts"] or 0) < ts - params.keep_ended_sec * NS:
            self.ended.popleft()

    @staticmethod
    def _end_reason(side: str, price: float, bids: list, asks: list, last: float | None) -> str:
        if side == "bid":
            if (last is not None and last <= price) or (asks and asks[0][0] <= price):
                return "eaten"
            if not bids or price < min(p for p, _ in bids):
                return "out"
            return "pulled"
        if (last is not None and last >= price) or (bids and bids[0][0] >= price):
            return "eaten"
        if not asks or price > max(p for p, _ in asks):
            return "out"
        return "pulled"

    def _recheck_lost(self, ts: int, bids: list, asks: list, last: float | None,
                      threshold: float | None, tick: float | None, params: WallParams) -> None:
        """复核移出可见档位的挂单：被吃、走远、回到视野后仍在（接着算）或已不在（撤走）。"""
        for key, wall in list(self.lost.items()):
            side, price = key
            levels = bids if side == "bid" else asks
            crossed = (last is not None and (last <= price if side == "bid" else last >= price)) or \
                (side == "bid" and asks and asks[0][0] <= price) or (side == "ask" and bids and bids[0][0] >= price)
            far = bool(tick) and last is not None and abs(last - price) > params.far_ticks * tick
            in_view = bool(levels) and min(p for p, _ in levels) <= price <= max(p for p, _ in levels)
            if crossed:
                status = "eaten"
            elif far:
                status = "far"
            elif in_view:
                size = dict(levels).get(price, 0)
                if threshold is not None and size >= threshold:
                    del self.lost[key]
                    self.ended.remove(wall)
                    wall.update(status="holding", end_ts=None)
                    self.active[key] = wall
                    continue
                status = "pulled"
            else:
                continue
            wall["status"] = status
            wall["end_ts"] = ts
            wall["remain"] = dict(levels).get(price, 0)   # 结束时这个价位还剩多少（算撤单量用）
            del self.lost[key]
            self.end_log.append(wall)
            self._note_ended(wall)                # 复核确认撤走 / 被吃：若它消失之后没有更新的事件，就成为“最新”

    def _in_prev_view(self, side: str, price: float) -> bool:
        if self.full_view:
            return bool(self.prev_window) and self.prev_window[0] <= price <= self.prev_window[1]
        lo_hi = self.prev_range.get(side)
        return bool(lo_hi) and lo_hi[0] <= price <= lo_hi[1]

    def _track_peaks(self, visible: dict) -> None:
        """挂单峰值：价位离开可见档位（或量清零）即结束一次出现，峰值交给引擎计入当日分布。"""
        for key in list(self.level_peaks):
            if key not in visible:
                self.finished_peaks.append(self.level_peaks.pop(key))
        for key, size in visible.items():
            self.level_peaks[key] = max(self.level_peaks.get(key, 0), size)

    def pop_peaks(self) -> list:
        out, self.finished_peaks = self.finished_peaks, []
        return out

    def _moved(self, wall: dict, ts: int, params: WallParams, tick: float | None) -> bool:
        """挪价：同方向、价位相近、手数相近的大单刚消失（或正在消失）。"""
        if not params.move_dedupe:
            return False
        step = (tick or 1.0) * params.move_ticks + 1e-9
        candidates = [(s, p, n) for t, s, p, n in self.recent_gone if ts - t <= params.move_sec * NS]
        candidates += [(w["side"], w["price"], w["peak"]) for w in self.active.values()
                       if w is not wall and w.get("missing_since") is not None]
        return any(s == wall["side"] and p != wall["price"] and abs(p - wall["price"]) <= step
                   and abs(n - wall["size"]) <= params.move_size_ratio * n for s, p, n in candidates)

    def update(self, ts: int, bids: list, asks: list, last: float | None,
               params: WallParams, tick: float | None = None, threshold: float | None = None,
               claim=None) -> list[tuple[str, dict]]:
        """处理一次盘口快照，返回 [("appear"|"hold", wall)]。tick 为最小变动价位，用于判断走远。

        claim(side, price)：新建一张单时问生命周期簿它是不是已有事件的一部分（引擎传入）。
        返回 "moved"（移位过去的）= 不判出生、不提醒；"same"（同一价位重建的）= 照常判断，提醒算原事件的；None = 新单。"""
        self.full_view = params.full_view
        return self._update(ts, bids, asks, last, params, tick, threshold, claim)

    def _update(self, ts, bids, asks, last, params, tick, threshold, claim) -> list[tuple[str, dict]]:
        """

        threshold：当日门槛模式（引擎传入当日累计 p99）。这时只在视野内新挂或加量的那一刻判断，失衡就立即提醒；
        不传则沿用旧规则（档位中位数倍数 + 稳住计时 + 双边比例）。"""
        day_mode = threshold is not None
        self._evict(ts, params)
        median = self.median(params)
        visible = {("bid", p): s for p, s in bids}
        visible.update({("ask", p): s for p, s in asks})
        if not day_mode:
            threshold = max(params.ratio * median, params.min_lots) if median is not None else None
        self._track_peaks(visible)
        while self.recent_gone and ts - self.recent_gone[0][0] > params.move_sec * NS:
            self.recent_gone.popleft()
        self._recheck_lost(ts, bids, asks, last, threshold, tick, params)
        if threshold is not None:
            for (side, price), size in visible.items():
                tracked = (side, price) in self.active
                if size < (threshold * params.keep_ratio if tracked else threshold):
                    continue
                wall = self.active.get((side, price))
                if wall is None:
                    wall = self.active[(side, price)] = {
                        "id": self.new_id(), "symbol": self.symbol, "side": side, "price": price,
                        "size": size, "peak": size, "median": median or threshold, "first_ts": ts, "last_ts": ts,
                        "end_ts": None, "status": "holding", "listed": False, "notified": False,
                        "symmetric": False, "one_sided_since": None,
                        # 当日门槛模式：这一价位上一快照就在视野内才算“新挂 / 加量”，否则是从边缘滑进来的
                        "slid": day_mode and not self._in_prev_view(side, price), "judged_size": None,
                        "claimed": claim(side, price) if claim and day_mode else None,
                    }
                wall.update(size=size, peak=max(wall["peak"], size), last_ts=ts, missing_since=None,
                            median=threshold if day_mode else median)
        for key, wall in list(self.active.items()):
            if wall["last_ts"] == ts:
                continue
            reason = self._end_reason(wall["side"], wall["price"], bids, asks, last)
            if reason == "pulled":
                # 量掉到门槛以下：先缓 pull_grace_sec，期间回来就接着算，避免一闪就判撤走
                if wall.get("missing_since") is None:
                    wall["missing_since"] = ts
                if ts - wall["missing_since"] < params.pull_grace_sec * NS:
                    continue
            wall["status"] = reason
            wall["end_ts"] = ts
            wall["vanished_ts"] = ts                  # 从可见档位消失的时刻，用来比较哪个事件更新
            wall["remain"] = dict(bids if wall["side"] == "bid" else asks).get(wall["price"], 0)
            self.ended.append(self.active.pop(key))
            if wall["status"] == "out":
                self.lost[key] = wall
            if wall["status"] in ("pulled", "out"):   # 撤走 / 移出：可能是挪价，留给后面判断
                self.recent_gone.append((ts, wall["side"], wall["price"], wall["peak"]))
            self.end_log.append(wall)
            self._note_ended(wall)

        total ={"bid": sum(s for _, s in bids), "ask": sum(s for _, s in asks)}
        opposite = {"bid": total["ask"], "ask": total["bid"]}
        # 对面一侧最大的大单：包括移出 5 档但位置还记着的（价格一动就掉出视野的那种），避免误判成单边
        big_side = {"bid": 0, "ask": 0}
        for w in list(self.active.values()) + list(self.lost.values()):
            big_side[w["side"]] = max(big_side[w["side"]], w["size"])
        opposite_big = {"bid": big_side["ask"], "ask": big_side["bid"]}
        # 对面单笔最大：可见档位里最大的一档，或记着的对面大单（给页面的“双方差距 N 倍才提醒”用）
        level_max = {"bid": max((s for _, s in bids), default=0), "ask": max((s for _, s in asks), default=0)}
        # 稀疏合约（如临近交割、几乎无人交易的近月）：仍跟踪、仍标出位置，但不提醒
        sparse = bool(params.max_spread_ticks and tick and bids and asks
                      and (asks[0][0] - bids[0][0]) / tick > params.max_spread_ticks)
        self.sparse = sparse
        events = []
        if day_mode:
            if not params.restore_judge:
                # 去掉“恢复”：一直在视野里、没加量就达到门槛（比如门槛降了）的单，也照常判断，满足条件就提醒
                for (side, price), wall in self.active.items():
                    if wall.get("judged_size") is None and not wall.get("slid") and self._in_prev_view(side, price):
                        self.prev_sizes[(side, price)] = 0
            events = self._judge_day(ts, total, opposite, opposite_big, level_max, sparse, threshold, params, tick)
            prices = [p for p, _ in bids] + [p for p, _ in asks]
            self.prev_window = (min(prices), max(prices)) if prices else None
            self.prev_range = {side: (min(p for p, _ in levels), max(p for p, _ in levels))
                               for side, levels in (("bid", bids), ("ask", asks)) if levels}
            self.prev_sizes = visible
            for size in visible.values():
                self.window.append((ts, size))
                bisect.insort(self.ordered, size)
            return events
        for wall in self.active.values():
            share = opposite[wall["side"]] / max(total[wall["side"]], 1)
            band = params.symmetric_band if wall["symmetric"] else -params.symmetric_band
            big_share = opposite_big[wall["side"]] / max(wall["size"], 1)
            other = "ask" if wall["side"] == "bid" else "bid"
            wall["own_total"], wall["opp_total"] = total[wall["side"]], opposite[wall["side"]]
            wall["opp_max"] = max(level_max[other], opposite_big[wall["side"]])
            wall["symmetric"] = params.symmetric_ratio > 0 and (
                share >= params.symmetric_ratio - band or big_share >= params.symmetric_ratio - band)
            if wall["symmetric"]:
                wall["one_sided_since"] = None
                continue
            if wall["one_sided_since"] is None:
                wall["one_sided_since"] = wall["first_ts"] if wall["first_ts"] == ts else ts
            held = (ts - wall["one_sided_since"]) / NS
            ratio = wall["size"] / wall["median"]
            if sparse:
                continue
            # 进列表不晚于弹出：“稳住”设为 0 秒时一出现就进列表并弹出
            if not wall["listed"] and held >= min(params.list_hold_sec, params.notify_hold_sec):
                wall["listed"] = True
                events.append(("appear", wall))
            if not wall["notified"] and (held >= params.notify_hold_sec or ratio >= params.instant_ratio) \
                    and held >= min(params.list_hold_sec, params.notify_hold_sec):
                wall["notified"] = True
                wall["listed"] = True             # 弹出过也算提醒过（“稳住”设为 0 秒时可能还没到进列表的时间）
                events.append(("hold", wall))
        for size in visible.values():
            self.window.append((ts, size))
            bisect.insort(self.ordered, size)
        return events

    def _judge_day(self, ts, total, opposite, opposite_big, level_max, sparse, threshold, params, tick) -> list:
        """当日门槛模式的提醒判定：只在视野内新挂 / 加量那一刻判断一次，失衡即提醒（不需要稳住）。
        - 从视野边缘滑进来的：只跟踪、只标位置，不提醒；之后在视野内再加够一个门槛的量才重新判断。
        - 当时两边平衡：这张单不提醒；之后对面撤走也不补提醒，除非它再加够一个门槛的量。
        - 挪价（同方向、价位相近、手数相近的大单刚消失）：不重复提醒。"""
        events = []
        for wall in self.active.values():
            side, price, size = wall["side"], wall["price"], wall["size"]
            other = "ask" if side == "bid" else "bid"
            wall["own_total"], wall["opp_total"] = total[side], opposite[side]
            wall["opp_max"] = max(level_max[other], opposite_big[side])
            if wall["listed"]:
                continue
            if wall.get("claimed") == "moved":    # 移位过去的：是原事件的一部分，不判出生、不提醒
                continue
            grew = size > self.prev_sizes.get((side, price), 0) and self._in_prev_view(side, price)
            judged = wall.get("judged_size")
            if judged is None and (wall.get("slid") or not grew):
                wall["judged_size"] = size        # 滑入、或从移出 5 档恢复：记下当时的量，不提醒
                self._log_judge(ts, wall, "滑入" if wall.get("slid") else "恢复", threshold)
                continue
            if judged is not None and not (grew and size - judged >= threshold):
                continue
            wall["judged_size"] = size
            imbalanced = (total[side] >= params.imbalance_ratio * max(opposite[side], 1)
                          and size >= params.imbalance_ratio * max(wall["opp_max"], 1))
            wall["symmetric"] = not imbalanced
            if not imbalanced or sparse:
                self._log_judge(ts, wall, "平衡" if not imbalanced else "稀疏", threshold)
                continue
            if self._moved(wall, ts, params, tick):
                wall["moved"] = True
                self._log_judge(ts, wall, "挪价", threshold)
                continue
            wall["listed"] = wall["notified"] = True
            self._log_judge(ts, wall, "提醒", threshold)
            events.append(("appear", wall))
        return events

    def _log_judge(self, ts: int, wall: dict, result: str, threshold: float) -> None:
        self.judge_log.append({
            "ts_ms": ts // 1_000_000, "wall_id": wall["id"], "side": wall["side"], "price": wall["price"],
            "size": wall["size"], "result": result, "threshold": round(threshold),
            "own_total": wall.get("own_total"), "opp_total": wall.get("opp_total"), "opp_max": wall.get("opp_max"),
        })

    @staticmethod
    def view(wall: dict, now_ts: int | None = None) -> dict:
        end = wall["end_ts"] or now_ts or wall["last_ts"]
        return {
            "id": wall["id"], "symbol": wall["symbol"], "side": wall["side"], "price": wall["price"],
            "size": wall["size"], "peak": wall["peak"], "median": wall["median"],
            "ratio": round(wall["size"] / wall["median"], 1),
            "held_sec": max(0, round((end - wall["first_ts"]) / NS)),
            "first_ts": wall["first_ts"] // 1_000_000, "status": wall["status"],
            "symmetric": wall.get("symmetric", False),
            "own_total": wall.get("own_total"), "opp_total": wall.get("opp_total"), "opp_max": wall.get("opp_max"),
            # 撤单量 / 被吃量由引擎结合逐笔成交计算：需要最后一次看到的时间、结束时间和结束时剩余量
            "last_seen_ms": wall["last_ts"] // 1_000_000, "end_ms": (wall["end_ts"] or 0) // 1_000_000,
            "remain": wall.get("remain"),
        }

    def _note_ended(self, wall: dict) -> None:
        # “最新”（橙色）= 确认撤走或被吃的挂单中，从可见档位消失得最晚的一个。
        # 移出 5 档还没复核的是蓝色虚线，不算；复核确认后，若它消失之后没有更新的事件才成为最新。
        # 只记提醒过的挂单；双边对称等没提醒过的不标
        if not wall.get("listed") or wall["status"] not in ("pulled", "eaten"):
            return
        current = self.last_ended
        if current is None or current.get("vanished_ts", 0) <= wall.get("vanished_ts", 0):
            self.last_ended = wall

    def marks(self, now_ts: int, last: float | None = None, tick: float | None = None,
              params: WallParams | None = None) -> list[dict]:
        """订单流价格蓝标：仍挂着的；移出视野但位置还没被否定的；刚被吃掉的（标出被吃位置）。"""
        params = params or WallParams()
        # 双边对称的挂单不提醒，也不画蓝标（订单流里挂单格仍以淡色细框显示）
        # 已提醒过的挂单之后即使变成双边，蓝标也保留到它结束
        out = [{**self.view(w, now_ts), "lost": False} for w in self.active.values()
               if not w.get("symmetric") or w.get("listed")]
        # 移出 5 档的位置记忆只画提醒过、且不是双边的挂单，避免跟着价格挪动的大单留下一串蓝标
        out += [{**self.view(w, now_ts), "lost": True} for w in self.lost.values()
                if w.get("listed") and not w.get("symmetric")]
        for wall in self.ended:
            if wall["status"] != "eaten" or now_ts - (wall["end_ts"] or 0) > params.eaten_mark_sec * NS:
                continue
            if tick and last is not None and abs(last - wall["price"]) > params.far_ticks * tick:
                continue
            out.append({**self.view(wall, now_ts), "lost": True, "eaten_ms": wall["end_ts"] // 1_000_000})
        # 最近一次结束的挂单（不论撤、吃、移出）另外标色，直到下一个挂单结束才换位置
        last_one = self.last_ended
        if last_one is not None and last_one["status"] != "holding":
            same = next((m for m in out if m["id"] == last_one["id"]), None)
            if same is not None:
                same["last"] = True
            else:
                out.append({**self.view(last_one, now_ts), "lost": True, "last": True})
        return out

    def views(self, now_ts: int) -> list[dict]:
        return [self.view(w, now_ts) for w in list(self.active.values()) + list(self.ended)]
