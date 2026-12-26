"""大挂单生命周期（回放和实盘共用一份）：每张达到门槛的单从出现起逐帧跟踪状态，直到撤单 / 破位，或到收盘仍在。

状态（以买方大单为例，卖方大单买卖反过来）：
- 在：墙价这一档还在。在“在”里面会发生：
  支撑（看得见它，价格往它逼近、它还在）、被打（这一价一帧成交 ≥ 门槛 × ADD_RATIO）、补（大单这一价新挂的量，
  被打中补的不受三分之一限制）、移位（一下撤掉一半以上，同一帧或下一帧本侧冒出手数相近的新单 = 同一张单换了位置）、
  吃（墙价被打空、价格走过去，且有成交 → 进入争夺）；
- 移：价格走开看不见它，默认还在；回到视野还在 = 回到“在”，不在了 = 撤单；
- 撤单：墙价被吃之前从峰值撤掉一半以上（扣掉成交，持续 pull_grace_sec），或没成交就撤空、价格走过去，结束；
- 争夺：墙价被吃之后。防守区（墙价及往防守方向 ZONE_TICKS 格）还有 ≥ 门槛 × BIG_RATIO 的单，
  或近 FIGHT_SEC 秒补 / 反攻 ≥ 门槛 × BIG_RATIO，就继续争夺；里面会发生 补（防守区）、攻（墙价及以外的主动成交）；
- 破位：争夺中价格直接打穿防守区，或争夺条件全都不满足持续 BREAK_SEC 秒，结束。

WallLife 逐帧推进（step）；follow_wall 是回放用的整段跑法；LifeBook 是实盘每个合约的生命周期簿（并单、补弹、页面徽标）。
"""
from __future__ import annotations

import bisect
from collections import defaultdict, deque

MS = 1_000_000

FLASH_SEC = 5      # 5 秒内撤掉 = 闪单
SHORT_SEC = 20     # 5–20 秒撤掉 = 短挂；20 秒以上 = 长挂
PULL_RATIO = 0.5   # 从峰值算起撤掉这么多（不算被成交吃掉的部分）才算撤单
FAR_TICKS = 20     # 离最新价超过这么多格 = 走远过（只做标记，不算结束）
ZONE_TICKS = 5     # 防守区：墙价及往防守方向 5 格
BIG_RATIO = 1.0    # 争夺中“大单 / 强补 / 强反攻”的标准 = 门槛 × 这个比例（2026-11-10 起 1 倍：没达到门槛的拉锯不算争夺）
FIGHT_SEC = 2.0    # 补、反攻按最近这么多秒累计
BREAK_SEC = 1.0    # 争夺条件全都不满足持续这么久 = 破位
NOTE_RATIO = 0.1   # 一帧里被打 / 反攻超过门槛 × 这个比例才写进时间线（数字照样全部累计）
MOVE_MS = 1000     # 移位：旧位置消失、新位置出现相隔不超过这么久（同一帧或相邻帧）
MOVE_SIZE = 0.3    # 移位：新旧手数相差不超过这个比例
ADD_RATIO = 1 / 3  # 补、打：一帧里补的量 / 在大单这一价的成交 ≥ 门槛 × 这个比例才算（被打中的补不受限）
TAIL_MS = 60_000   # 被吃 / 撤掉一半结束后，这一价接着记账最多这么久（这一价空了、价格走过去就提前结账）
PROMOTE_SEC = 0    # 补弹：滑入的单在视野内累计挂住这么久（移出视野暂停计时），就补提醒
NEAR_TICKS = 10    # 补弹：对面一档起 10 格以内出现过能和它平衡的单，就不补提醒


def fate_of(status: str | None, life_sec: float) -> str:
    if status is None:
        return "到收盘仍在"
    if status == "broken":
        return "破位"
    if status == "moved":
        return "移位"
    if status == "eaten":
        return "被吃"
    if life_sec < FLASH_SEC:
        return "闪单(<5秒撤)"
    if life_sec < SHORT_SEC:
        return "短挂(5-20秒撤)"
    return "长挂(≥20秒撤)"


class WallLife:
    """一张单的生命周期。用出现那一帧初始化，之后每来一帧调用 step(帧, 两帧之间的逐笔成交)。
    帧 = (ts_ms, bids, asks, last, src)；成交 = (ts_ms, price, size, side, ...)，side 为 buy / sell / 其他。
    final 不为 None 即结束（pulled 撤单 / broken 破位）。"""

    def __init__(self, wall: dict, frame, tick: float, params, thr: float):
        self.params, self.tick = params, tick
        self.bid = wall["side"] == "bid"
        self.sgn = 1 if self.bid else -1                    # 防守方向：买单往下、卖单往上
        self.W = wall["price"]
        self.zone = self._zone()
        self.big, self.add_min = BIG_RATIO * thr, max(5, ADD_RATIO * thr)
        self.hit_side = "sell" if self.bid else "buy"
        self.me, self.they = ("买", "卖") if self.bid else ("卖", "买")
        self.up_word = "往上打" if self.bid else "往下打"
        self.first_ms = wall["first_ts"] // MS
        own0, opp0 = self._split(frame)
        self.prev_own, self.prev_opp, self.prev_own_list = dict(own0), dict(opp0), own0
        self.size = self.prev_own.get(self.W, wall["size"])
        self.peak, self.sp_cancel = self.size, 0
        self.state, self.final, self.end_ms = "hold", None, None
        self.timeline = [[self.first_ms, "出现", self.W]]
        self.visible, self.low_since, self.weak_since, self.went_far = True, None, None, False
        self.last_hit, self.gap_prev, self.returned_at = None, None, None   # 最近一次被打；上一帧本侧一档离它几格
        self.held_n = self.contests = self.supports = 0
        self.support_gaps = defaultdict(int)
        self.segments, self.moves, self.pending_move = [], 0, None        # 移位后的价位 [[时刻, 新价位]]
        self.tot = defaultdict(int)       # 全程累计：wall_eat / wall_cancel / wall_add / zone_eat / zone_add / zone_cancel / up
        self.lvl_eat = defaultdict(int)   # 每个价位从挂出来到被打空的主动成交
        self.hist = deque()
        self.prev_ts = self.first_ms
        # 账（只记大单这一价，每帧都记、不设门槛）：起始 + 补 − 成交 − 撤 = 剩余；被吃 / 撤单 / 移位时结账
        self.led = {"start": self.size, "add": 0, "eat": 0, "cancel": 0}
        self.gap_hit = 0                  # 看不见它的那几帧里，它这一价的主动成交（回到视野时一起结算）
        self.sp_eat = 0                   # 从峰值算起被成交了多少（和 sp_cancel 一起判断“少了一半”是吃的还是撤的）
        self.tail_open = False            # 事件结束后还在接着记这一价的账（结完账才写最终结局）
        self.stage_end_ms = None          # 这一段（出现 → 被吃 / 撤单 / 移位）结束的时刻；之后的争夺不算
        self.move_ticks = None            # 移位：往市价靠近为 +（多单往上、空单往下）
        # 融化时间（2026-11-11 重定义）：价格到了大单这一价（它成了本侧一档）开始计时，这一价被打穿结束；
        # 补单继续计时；价格往有利方向再走一格（它不再是一档）清零，等下次到价重来；撤单 = 0s；移位本身结束事件。
        # 快照有间隔：开始在 (上一帧, 到价那一帧]，结束在 (上一帧, 打穿那一帧]，所以记一个范围 [lo, hi]。
        self.melt_at = self.first_ms if own0 and own0[0][0] == self.W else None   # 这一轮到价的时刻（出生就在一档 = 出生时）
        self.melt_at_prev = self.first_ms
        self.melt_prev = self.first_ms
        self.melt_reach = 1 if self.melt_at is not None else 0                    # 到价过几次
        self.melt_res = None                                                    # (结果, lo, hi, 点估计)：打穿 / 撤
        # 位移：出现时按对手价一进场，期间本侧一档最好到过哪（多单：买一最高；空单：卖一最低），单位格，可为负
        self.entry = opp0[0][0] if opp0 else None
        self.best_own = own0[0][0] if own0 else None

    def _zone(self) -> list:
        return [round(self.W - self.sgn * k * self.tick, 6) for k in range(ZONE_TICKS + 1)]

    def _split(self, f):
        return (f[1], f[2]) if self.bid else (f[2], f[1])

    def _beyond(self, p, own, opp, last) -> bool:          # 价格已经走过 p（买单：跌到 p 下面）
        if self.bid:
            return (last is not None and last < p) or (bool(own) and own[0][0] < p) or (bool(opp) and opp[0][0] <= p)
        return (last is not None and last > p) or (bool(own) and own[0][0] > p) or (bool(opp) and opp[0][0] >= p)

    @staticmethod
    def _in_view(p, levels) -> bool:
        return bool(levels) and min(q for q, _ in levels) <= p <= max(q for q, _ in levels)

    def _keep(self, own, opp, own_list, ts) -> None:
        self.prev_own, self.prev_opp, self.prev_own_list, self.prev_ts = own, opp, own_list, ts

    def _end(self, status: str, ts: int, text: str, price) -> None:
        self.final, self.end_ms = status, ts
        # 撤单：融化时间就是 0s（之前因为价格擦过、撤空走过去而先记成“打穿”的，也以撤单为准）
        if status == "pulled":
            self.melt_res = ("撤", 0, 0, 0, 0, 0, ts)
        if self.stage_end_ms is None:
            self.stage_end_ms = ts
        self.timeline.append([ts, text, price])

    @property
    def disp(self):
        """位移（格）：多单 = 期间买一最高 − 出现时卖一；空单 = 出现时买一 − 期间卖一最低。"""
        if self.entry is None or self.best_own is None:
            return None
        d = (self.best_own - self.entry) if self.bid else (self.entry - self.best_own)
        return round(d / (self.tick or 1))

    @property
    def ledger(self) -> dict:
        return {**self.led, "remain": self.size}

    def _melt_step(self, frame, trades, own_list) -> None:
        """融化计时：到价（本侧一档 = 大单价）开始，打穿（这一价空了、价格走过去）结束；有利方向再走一格清零。"""
        if self.melt_res is not None:
            return
        ts = frame[0]
        own, opp = self._split(frame)
        if self._beyond(self.W, own, opp, frame[3]):                    # 打穿
            if self.melt_at is not None:
                lo, hi, point = max(0, self.melt_prev - self.melt_at), ts - self.melt_at_prev, ts - self.melt_at
                gs, ge = self.melt_at - self.melt_at_prev, ts - self.melt_prev   # 开始、结束各自的快照间隔
            else:                                                       # 一帧之内到价并打穿
                lo, hi, point, gs, ge = 0, ts - self.melt_prev, 0, None, ts - self.melt_prev
            self.melt_res = ("打穿", lo, hi, point, gs, ge, ts)
        elif own and own[0][0] == self.W:                              # 在一档：到价，持续计时（补单不影响）
            if self.melt_at is None:
                self.melt_at, self.melt_at_prev = ts, self.melt_prev
                self.melt_reach += 1
        elif own and self.melt_at is not None and (own[0][0] - self.W) * self.sgn >= self.tick - 1e-9:
            self.melt_at = None                                         # 往有利方向再走一格：清零，等下次到价
        self.melt_prev = ts

    @property
    def melt(self) -> dict:
        """融化时间：kind = 打穿 / 撤（0s）/ 计时中 / 未打穿 / 未到价；lo、hi、point 单位毫秒。"""
        if self.melt_res is not None:
            kind, lo, hi, point, gs, ge, _ = self.melt_res
            return {"kind": kind, "lo": lo, "hi": hi, "point": point, "gs": gs, "ge": ge, "reach": self.melt_reach}
        if self.final is None or self.tail_open:
            if self.melt_at is not None:
                return {"kind": "计时中", "point": self.melt_prev - self.melt_at, "reach": self.melt_reach}
            return {"kind": "未到价" if not self.melt_reach else "等到价", "reach": self.melt_reach}
        return {"kind": "未打穿" if self.melt_reach else "未到价", "reach": self.melt_reach}

    def step(self, f, trades) -> None:
        if self.final is not None:
            if self.tail_open:
                self._tail(f, trades)
            return
        ts, _, _, last, _ = f
        tick, W, zone, tl = self.tick, self.W, self.zone, self.timeline
        own_list, opp_list = self._split(f)
        own, opp = dict(own_list), dict(opp_list)
        self._melt_step(f, trades, own_list)
        prev_own, prev_own_list = self.prev_own, self.prev_own_list
        if own_list and self.best_own is not None:    # 位移：本侧一档最好到过哪
            self.best_own = max(self.best_own, own_list[0][0]) if self.bid else min(self.best_own, own_list[0][0])
        elif own_list:
            self.best_own = own_list[0][0]
        if last is not None and abs(last - W) > FAR_TICKS * tick:
            self.went_far = True
        hit, lift = defaultdict(int), defaultdict(int)
        for t in trades:
            p_, n_, sd = t[1], t[2], t[3]
            if sd == self.hit_side or (sd not in ("buy", "sell") and p_ in prev_own):
                hit[p_] += n_
            else:
                lift[p_] += n_
        # 防守区逐价：吃 / 补 / 撤；某价被打空且价格走过去 = 吃 某价
        fadd = fcancel = feat = 0
        ate_wall = False                          # 这一帧墙价被打空且有成交 = 吃（才进入争夺）
        best_add = (0, None)
        for p in zone:
            if not (self._in_view(p, own_list) or self._in_view(p, prev_own_list)) and not hit.get(p):
                continue
            a, b, sv = prev_own.get(p, 0), own.get(p, 0), hit.get(p, 0)
            ad, cn = max(0, b - a + sv), max(0, a - sv - b)
            fadd, fcancel, feat = fadd + ad, fcancel + cn, feat + sv
            self.lvl_eat[p] += sv
            if ad > best_add[0]:
                best_add = (ad, p)
            if (a > 0 or sv) and b == 0 and self._beyond(p, own_list, opp_list, last):
                # 这一价被打空、价格走过去：有成交才算吃（写清全程成交、打空前剩多少、最后一下是成交还是撤）；没成交只是撤空
                if self.lvl_eat[p] and p == W and self.state == "hold":   # 吃只记大单这一价，吃了就进入争夺
                    ate_wall = True
                    tl.append([ts, f"吃 {p:g}（这一价全程被主动{self.they}{self.lvl_eat[p]}手；打空前剩{a}手，最后一下成交{sv}手、撤{cn}手）", p])
                self.lvl_eat[p] = 0
            elif b == 0 and a == 0:
                self.lvl_eat[p] = 0
        # 往上打：墙价及以上的主动成交（只在争夺中才算）
        up = sum(n for p, n in lift.items() if (p >= W if self.bid else p <= W))
        # 这一帧墙价被打空、价格走过去 = 这一帧起就进入争夺（这一帧的补 / 往上打也按争夺算）
        fighting = self.state == "contest" or ate_wall
        if not fighting:                          # 往上打和防守区的补只在争夺中才算
            up = 0
        else:                                     # 防守区的被打 / 补 / 撤也只累计争夺中的
            self.tot["zone_eat"] += feat
            self.tot["zone_cancel"] += fcancel
            if fadd >= self.add_min:
                self.tot["zone_add"] += fadd
        self.tot["up"] += up
        self.hist.append((ts, fadd if fadd >= self.add_min else 0, up))   # 近 2 秒的补只算够得上“补”的那几帧
        while self.hist and ts - self.hist[0][0] > FIGHT_SEC * 1000:
            self.hist.popleft()
        add2, up2 = sum(h[1] for h in self.hist), sum(h[2] for h in self.hist)
        zmax = max(own.get(p, 0) for p in zone)
        if fighting and fadd >= self.add_min:     # 争夺中防守区的补都算；守住时只算大单这一价的补（见下面）
            tl.append([ts, f"补 +{fadd}手（防守区，{best_add[1]:g}补得最多 {best_add[0]}手）", best_add[1]])
        if up >= self.add_min:                    # 攻：一帧至少门槛的三分之一
            tl.append([ts, f"{self.up_word} {up}手（墙价及以{'上' if self.bid else '下'}的主动{self.me}）", W])

        if self.state != "hold":
            far_end = zone[-1]
            if own.get(far_end, 0) == 0 and self._beyond(far_end, own_list, opp_list, last):   # 敌方直接打穿防守区
                self._end("broken", ts, f"破位（敌方打穿防守区，价格已过 {far_end:g}）", W)
                return
            if zmax >= self.big or add2 >= self.big or up2 >= self.big:
                self.weak_since = None
            else:
                self.weak_since = ts if self.weak_since is None else self.weak_since
                if ts - self.weak_since >= BREAK_SEC * 1000:
                    self._end("broken", ts, f"破位（防守区最大 {zmax}手，近{FIGHT_SEC:g}秒补{add2}手、"
                                            f"{self.up_word}{up2}手，都不到 {self.big:g}手）", W)
                    return
            self._keep(own, opp, own_list, ts)
            return

        # 墙价这一档（守住）
        w_view = self._in_view(W, own_list)
        if not w_view and not self._beyond(W, own_list, opp_list, last):
            if self.visible:                      # 移：看不见了，状态不确定，默认它还在（进出场照样记）
                tl.append([ts, f"移（看不见了，默认还在；离开前 {self.size}手）", W])
                self.visible = False
            self.gap_hit += hit.get(W, 0)         # 看不见时它这一价的成交也记着，回到视野时一起结算
            self.gap_prev = None
            self._keep(own, opp, own_list, ts)
            return
        if w_view and not self.visible:           # 回到可见范围：内部记一下，还在就回到“在”，不在了下面会判撤单
            tl.append([ts, f"在（回到视野，确认还在 {own.get(W, 0)}手）", W])   # 从“移”回到“在”，只在内部用，不显示
            self.visible, self.returned_at, self.gap_prev = True, ts, None
        size = self.size
        now, sv = own.get(W, 0), hit.get(W, 0)
        ad, cn = max(0, now - size + sv), max(0, size - sv - now)
        # 记账：每帧都记，看不见那段的成交一起算进来；起始 + 补 − 成交 − 撤 恒等于现在的量
        sv_led, self.gap_hit = sv + self.gap_hit, 0
        self.led["add"] += max(0, now - size + sv_led)
        self.led["cancel"] += max(0, size - sv_led - now)
        self.led["eat"] += sv_led
        # 移位：可见范围内，大单这一价一下撤掉一半以上（不是被成交吃掉），同一帧或下一帧本侧可见档位里
        # 新冒出一张手数相差不到 MOVE_SIZE 的单 = 同一张单换了位置。2026-11-10 起移位即结束这个事件（新价位另算新事件）
        if cn >= 0.5 * size and size >= self.big:
            self.pending_move = (ts, size)
        target = None
        if self.pending_move and ts - self.pending_move[0] <= MOVE_MS:
            base = self.pending_move[1]
            for p_, n_ in own_list:
                if p_ != W and n_ - prev_own.get(p_, 0) >= (1 - MOVE_SIZE) * base and abs(n_ - base) <= MOVE_SIZE * base:
                    target = p_
                    break
        elif self.pending_move:
            self.pending_move = None
        if target is not None:
            self.move_ticks = round((target - W) / tick) * (1 if self.bid else -1)
            self.moves += 1
            self.size = now
            self._end("moved", ts, f"移位 {W:g}→{target:g}（{self.pending_move[1]}→{own[target]}手，{self.move_ticks:+d}格）", W)
            return
        self.tot["wall_eat"] += sv
        self.tot["wall_cancel"] += cn
        self.sp_cancel = max(0, self.sp_cancel + cn - ad)
        self.sp_eat += sv
        if now >= self.peak:
            self.peak, self.sp_cancel, self.sp_eat = now, 0, 0
        # 支撑：看得见它，本侧一档往它逼近（离它更近了）而它还在
        gap = round(abs(own_list[0][0] - W) / tick) if own_list and now > 0 else None
        if gap is not None and self.gap_prev is not None and gap < self.gap_prev:
            self.supports += 1
            self.support_gaps[gap] += 1               # 撑按“逼近到离它几格”分别计数（后面算胜率用）
            tl.append([ts, f"支撑（价格逼近到离它{gap}格，大单还在 {now}手）", W])
        self.gap_prev = gap
        # 被打：这一价一帧成交 ≥ 门槛 × ADD_RATIO；被打的过程中（这一帧或上一帧被打）补的量都算补，否则补要 ≥ 门槛 × ADD_RATIO
        hit_now = sv >= self.add_min and not ate_wall   # 这一帧被吃了就只记“吃”，不再记打和补
        if hit_now:
            tl.append([ts, f"被打 {sv}手（大单这一价，剩{now}手）", W])
        fighting_here = hit_now or (self.last_hit is not None and ts - self.last_hit <= 1000)
        if ad and not ate_wall and (fighting_here or ad >= self.add_min):
            self.tot["wall_add"] += ad
            tl.append([ts, f"补 +{ad}手（大单这一价{'，被打中补' if fighting_here else ''}，现在{now}手）", W])
        if hit_now:
            self.last_hit = ts
        self.size = now
        if now == 0 and self._beyond(W, own_list, opp_list, last) and not ate_wall:   # 没成交就撤空、价格走过去 = 撤单
            self._end("pulled", ts, f"撤单（没成交就撤空了，峰值 {self.peak}手）", W)
            return
        if ate_wall:
            self.stage_end_ms = ts                # 这一段到被吃为止（之后的争夺不算）
            self.state, self.contests, self.weak_since = "contest", self.contests + 1, None
            tl.append([ts, f"争夺（墙价 {W:g} 已被吃，防守区最大 {zmax}手）", W])
        elif self.peak - now >= PULL_RATIO * self.peak:
            # 从峰值算起少了一半以上（被吃 + 撤合起来，2026-11-11 起）持续 pull_grace_sec = 结束。吃的多记“被吃”，撤的多记“撤单”。
            # 结束后这一价接着记账（_tail），结完账再写最终结局
            self.low_since = ts if self.low_since is None else self.low_since
            grace = self.params.pull_grace_sec * 1000
            if ts - self.low_since >= grace:
                why = f"峰值 {self.peak}手 → 剩 {now}手，其中被吃 {self.sp_eat}、撤 {self.sp_cancel}"
                if self.sp_eat > self.sp_cancel:
                    self._end("eaten", ts, f"被吃（少了一半以上：{why}）", W)
                elif self.returned_at is not None and ts - self.returned_at <= grace + 600:
                    self._end("pulled", ts, f"撤单（移回来时已不在：{why}）", W)
                else:
                    self._end("pulled", ts, f"撤单（少了一半以上：{why}）", W)
                self.tail_open = now > 0
                return
        else:
            self.low_since = None
        self._keep(own, opp, own_list, ts)

    def _tail(self, f, trades) -> None:
        """结束后接着记这一价的账：成交 / 撤 / 补照样累计，剩余手数实时更新；这一价空了且价格走过去、
        或价格已经走过它、或满 TAIL_MS，就结账（写一条“结账”进时间线）。"""
        ts, W = f[0], self.W
        own_list, opp_list = self._split(f)
        own = dict(own_list)
        self._melt_step(f, trades, own_list)               # 被吃掉一半结束后，接着等它被打穿
        sv = sum(t[2] for t in trades if t[1] == W and (t[3] == self.hit_side or (t[3] not in ("buy", "sell") and W in self.prev_own)))
        if self._in_view(W, own_list) or own.get(W):
            now, size = own.get(W, 0), self.size
            sv_led, self.gap_hit = sv + self.gap_hit, 0
            self.led["add"] += max(0, now - size + sv_led)
            self.led["cancel"] += max(0, size - sv_led - now)
            self.led["eat"] += sv_led
            self.size = now
        else:
            self.gap_hit += sv
        self.prev_own = own
        passed = self._beyond(W, own_list, opp_list, f[3])
        if (self.size == 0 and passed) or passed or ts - self.end_ms >= TAIL_MS:
            self.tail_open = False
            l = self.led
            self.timeline.append([ts, f"结账（起{l['start']} +补{l['add']} −成交{l['eat']} −撤{l['cancel']} = 剩{self.size}）", W])

    @property
    def status(self) -> str:
        """页面显示用的当前状态：在 / 移 / 争夺 / 撤单 / 破位。"""
        if self.final == "broken":
            return "破位"
        if self.final == "pulled":
            return "撤单"
        if self.final == "moved":
            return "移位"
        if self.final == "eaten":
            return "被吃"
        if self.final == "expired":
            return "跟踪到期"
        if self.final == "stopped":
            return "停止监控"
        if self.state == "contest":
            return "争夺"
        return "在" if self.visible else "移"

    def result(self, end_ms: int) -> dict:
        return {"final": self.final, "end_ms": self.end_ms if self.final else end_ms, "peak": self.peak,
                "timeline": self.timeline, "went_far": self.went_far,
                "eaten": self.tot["wall_eat"], "cancelled": self.tot["wall_cancel"], "held": self.held_n,
                "contests": self.contests, "segments": self.segments, "moves": self.moves, "supports": self.supports,
                "support_gaps": dict(sorted(self.support_gaps.items(), reverse=True)), "totals": dict(self.tot),
                "ledger": self.ledger, "disp": self.disp, "move_ticks": self.move_ticks, "stage_end_ms": self.stage_end_ms,
                "melt": self.melt}


def follow_wall(wall: dict, quote: list, times: list, trades: list, tr_times: list, tick: float, params,
                thr: float) -> dict:
    """回放：从出现那一帧起把整段帧喂给 WallLife，两帧之间的逐笔成交按时间切好。"""
    i0 = bisect.bisect_left(times, wall["first_ts"] // MS)
    life = WallLife(wall, quote[i0], tick, params, thr)
    for f in quote[i0 + 1:]:
        a_, b_ = bisect.bisect_right(tr_times, life.prev_ts), bisect.bisect_right(tr_times, f[0])
        life.step(f, trades[a_:b_])
        if life.final is not None and not life.tail_open:
            break
    return life.result(times[-1])


# ---------- 实盘：每个合约一份生命周期簿 ----------
TAG_MS = 4000        # 出生、撤单、破位徽标保留这么久（和回放页面一致）
INNER_MS = 1000      # 撑 / 打 / 补 / 吃 / 攻 / 移位：回放只在发生那一帧显示；实盘页面每 0.5 秒取一次，保留 1 秒免得漏看
ENDED_KEEP_MS = 1800 * 1000   # 结束的事件保留多久（查状态、最近一次结束标色用）
LOST_DROP_MS = 3600 * 1000    # 看不见超过这么久的事件不再跟踪（回放一个时段最长 2 小时，实盘整天连着跑，免得越积越多）
INNER = [("支撑", "撑"), ("被打", "打"), ("吃 ", "吃"), ("补 +", "补"), ("往上打", "攻"), ("往下打", "攻")]


class LifeBook:
    """实盘一个合约的全部事件。一个事件 = 一张达到门槛的单（WallTracker 建的单），从出现跟到撤单 / 破位。
    每个快照的调用顺序（见 engine._on_snapshot）：step（先推进已有事件，移位要在新单判出生之前认出来）
    → WallTracker.update(claim=book.claim) → after_update（给新单建事件或并进已有事件）→ on_judge / on_alert。
    并单：实盘 WallTracker 在同一价位重建的单并进原事件（回放 label 的并单规则，按时间顺序做）。
    移位（2026-11-10 起）结束原事件，新价位上的单是新事件、照常判断要不要提醒。
    补弹：出生是“滑入”、没弹出过的事件，在视野内累计挂住 PROMOTE_SEC 秒（移出视野暂停计时），
    这期间对面一档起 NEAR_TICKS 格以内没出现过能和它平衡的单，就补一次提醒。对面的单包括看得见的档位和对面的事件（按峰值）。
    同一个事件只提醒一次（弹出或补弹）。"""

    def __init__(self, symbol: str, params):
        self.symbol, self.params = symbol, params
        self.events: dict = {}        # 事件 id（原始那张单的 id）-> 事件
        self.owner: dict = {}         # WallTracker 单 id -> 事件 id
        self.active: list = []        # 还没结束的事件 id
        self.frame = None             # 最近一帧
        self.promotions: list = []    # 本帧要补弹的事件
        self.logs: list = []          # 新写进时间线的条目（引擎记录用）
        self.last_ended = None        # 最近一次结束的提醒过的事件（页面标色）

    # ----- 每帧 -----
    def step(self, frame, trades: list) -> None:
        """trades：最近一段的逐笔成交 (ts_ms, price, size, side, ...)，按时间排好，至少覆盖到上一帧。"""
        self.frame = frame
        ts = frame[0]
        keep = []
        for eid in self.active:
            ev = self.events[eid]
            life = ev["life"]
            n0 = len(life.timeline)
            life.step(frame, [t for t in trades if life.prev_ts < t[0] <= ts])
            for row in life.timeline[n0:]:
                self.logs.append((ev, row))
            if life.final is None:
                self._promote_step(ev, frame)
            if life.final is not None:
                if ev["end_ms"] is None:          # 刚结束
                    ev["end_ms"] = life.end_ms
                    if ev["alert_ms"] is not None:
                        self.last_ended = ev
                if life.tail_open:                # 还在接着记账：留在 active 里继续推进（不再并单、不再补弹）
                    keep.append(eid)
                continue
            if life.visible:
                ev["seen_ms"] = ts
            elif ts - ev["seen_ms"] > LOST_DROP_MS:
                ev["end_ms"] = ts             # 不再跟踪（不算结束，没有结局）
                continue
            keep.append(eid)
        self.active = keep
        for eid in [e for e, ev in self.events.items()
                    if ev["end_ms"] is not None and ts - ev["end_ms"] > ENDED_KEEP_MS]:
            for wid in self.events.pop(eid)["members"]:
                self.owner.pop(wid, None)

    def _find(self, side: str, price: float):
        for eid in self.active:
            ev = self.events[eid]
            if ev["side"] == side and ev["life"].final is None and ev["life"].W == price:
                return ev
        return None

    def claim(self, side: str, price: float):
        ev = self._find(side, price)
        if ev is None:
            return None
        return "moved" if ev["life"].segments else "same"

    def after_update(self, tracker, tick: float) -> None:
        """WallTracker 这一帧新建的单：并进已有事件，或建一个新事件。"""
        frame = self.frame
        for wall in tracker.active.values():
            wid = wall["id"]
            if wid in self.owner:
                continue
            ev = self._find(wall["side"], wall["price"]) if wall.get("claimed") else None
            if ev is not None:
                ev["members"].add(wid)
                self.owner[wid] = ev["id"]
                continue
            if wall["first_ts"] // MS != frame[0]:
                continue                  # 簿建立之前就有的单（重启后第一帧）：下一帧不会再碰到，不建事件
            life = WallLife(wall, frame, tick, self.params, wall["median"])
            self.events[wid] = {"id": wid, "side": wall["side"], "price": wall["price"], "first_ms": frame[0],
                                "life": life, "members": {wid}, "birth": None, "birth_ms": None,
                                "alert_ms": None, "promoted": False, "promote": None, "end_ms": None,
                                "seen_ms": frame[0]}
            self.owner[wid] = wid
            self.active.append(wid)

    def on_judge(self, row: dict) -> None:
        """WallTracker 的出生判定（只看原始那张单的第一次判定）。滑入 = 开始补弹计时。"""
        ev = self.events.get(self.owner.get(row["wall_id"]))
        if ev is None or ev["id"] != row["wall_id"] or ev["birth"] is not None:
            return
        ev["birth"], ev["birth_ms"] = row["result"], row["ts_ms"]
        if row["result"] == "滑入" and ev["alert_ms"] is None:
            ev["promote"] = {"size": ev["life"].size, "vis": 0, "prev_ts": None, "prev_vis": False}
            self._promote_step(ev, self.frame)      # 出现那一帧也算（回放 promote_slid 从出现那一帧开始）

    def on_alert(self, wall: dict, ts_ms: int):
        """WallTracker 要弹出这张单：返回所属事件；这个事件已经提醒过就返回 None（不重复提醒）。"""
        ev = self.events.get(self.owner.get(wall["id"]))
        if ev is None:
            return {"id": wall["id"]}                # 没有事件（重启前就有的单）：照旧弹出
        if ev["alert_ms"] is not None:
            return None
        ev["alert_ms"], ev["promote"] = ts_ms, None
        return ev

    def _promote_step(self, ev: dict, frame) -> None:
        pr = ev["promote"]
        if pr is None or ev["alert_ms"] is not None:
            return
        ts, bids, asks = frame[0], frame[1], frame[2]
        side, price = ev["side"], ev["price"]
        own, opp = (bids, asks) if side == "bid" else (asks, bids)
        in_view = bool(own) and min(p for p, _ in own) <= price <= max(p for p, _ in own)
        if in_view:
            pr["size"] = dict(own).get(price, 0)
        if opp:
            best, step = opp[0][0], NEAR_TICKS * (ev["life"].tick or 1) + 1e-9
            cands = [n for p, n in opp if abs(p - best) <= step]
            cands += [o["life"].peak for o in self.events.values()
                      if o["side"] != side and (o["end_ms"] is None or o["end_ms"] >= ts)
                      and abs(o["price"] - best) <= step]
            if pr["size"] and pr["size"] < self.params.imbalance_ratio * max(cands, default=0):
                ev["promote"] = None                  # 对面出现过能和它平衡的单：不补提醒
                return
        if pr["prev_vis"] and pr["prev_ts"] is not None:
            pr["vis"] += ts - pr["prev_ts"]
        pr["prev_vis"], pr["prev_ts"] = in_view and pr["size"] > 0, ts
        if in_view and pr["size"] > 0 and pr["vis"] >= self.params.promote_hold_sec * 1000:
            ev["promote"], ev["alert_ms"], ev["promoted"] = None, ts, True
            self.promotions.append((ev, pr["size"]))

    def pop(self) -> tuple[list, list]:
        promotions, logs = self.promotions, self.logs
        self.promotions, self.logs = [], []
        return promotions, logs

    # ----- 页面 -----
    def status_of(self, wall_id) -> str | None:
        ev = self.events.get(self.owner.get(wall_id))
        return ev["life"].status if ev else None

    def totals_of(self, wall_id) -> dict | None:
        """这个事件到现在为止：补了多少、撤了多少、被成交了多少（大单这一价 + 争夺时的防守区，撤单已扣掉成交）。"""
        ev = self.events.get(self.owner.get(wall_id))
        if ev is None:
            return None
        life, t = ev["life"], ev["life"].tot
        # 账：只算大单这一价（起始 + 补 − 成交 − 撤 = 剩余）；防守区（争夺时）另列；位移、移位格数、这一段结束时刻
        return {**life.ledger, "zone": {"add": t["zone_add"], "eat": t["zone_eat"], "cancel": t["zone_cancel"]},
                "disp": life.disp, "move": life.move_ticks, "stage_end_ms": life.stage_end_ms,
                "first_ms": ev["first_ms"], "end_ms": life.end_ms, "status": life.status, "tail": life.tail_open,
                "melt": life.melt, "timeline": list(life.timeline)}

    def event_of(self, wall_id):
        return self.events.get(self.owner.get(wall_id))

    def view(self, now_ms: int) -> tuple[list, list]:
        """返回 (徽标, 价格标记)。
        徽标 [{price, side, cls, short}]：出生（birth，保留 TAG_MS）；状态（state）：移 / 争 / 弹 持续到结束，撤 / 破 保留 TAG_MS；
        状态里面的事（inner）：撑 / 打 / 补 / 吃 / 攻 / 移位，保留 INNER_MS。
        价格标记：弹出过、还没结束的事件所在价位（看不见时 lost）；最近一次结束的提醒过的事件标 last。"""
        tags, marks = [], []

        def add(price, side, cls, short):
            tags.append({"price": price, "side": side, "cls": cls, "short": short})

        for ev in self.events.values():
            life, side = ev["life"], ev["side"]
            ended = ev["end_ms"] is not None
            if ended and now_ms - ev["end_ms"] > TAG_MS:
                continue
            if ev["birth"] and now_ms - ev["birth_ms"] < TAG_MS:
                add(ev["price"], side, "birth", ev["birth"][0])
            for ts, text, *where in reversed(life.timeline):
                if now_ms - ts >= TAG_MS:
                    break
                at = where[0] if where and where[0] is not None else life.W
                hit = next((s for k, s in INNER if text.startswith(k)), None)
                if hit and now_ms - ts < INNER_MS:
                    add(at, side, "inner", hit)
                elif text.startswith(("撤单", "破位", "移位", "被吃")):
                    add(at, side, "state", text[0])
            if ended:
                continue
            st = life.status
            if st == "移":
                add(life.W, side, "state", "移")
            elif st == "争夺":
                add(life.W, side, "state", "争")
            if ev["alert_ms"] is not None:
                add(life.W, side, "state", "弹")
                marks.append(self._mark(ev, now_ms, lost=st == "移"))
        last = self.last_ended
        if last is not None and last["id"] in self.events:
            marks.append({**self._mark(last, now_ms, lost=True), "last": True,
                          "status": {"broken": "broken", "moved": "moved", "eaten": "eaten"}.get(last["life"].final, "pulled"),
                          "cancelled": last["life"].tot["wall_cancel"], "traded": last["life"].tot["wall_eat"]})
        return tags, marks

    def _mark(self, ev: dict, now_ms: int, lost: bool) -> dict:
        life = ev["life"]
        end = ev["end_ms"] if life.final is not None else now_ms
        return {"id": ev["id"], "symbol": self.symbol, "side": ev["side"], "price": life.W, "size": life.size,
                "peak": life.peak, "held_sec": max(0, round((end - ev["first_ms"]) / 1000)), "status": "holding",
                "life": life.status, "lost": lost, "first_ts": ev["first_ms"]}
