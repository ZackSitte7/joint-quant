import pickle, glob
from datetime import datetime, timezone, timedelta
from pathlib import Path
import pandas as pd

TZ = timezone(timedelta(hours=8))
CACHE = Path('/workspace/.px_analysis/cache')


def load_series():
    out = []
    for f in sorted(CACHE.glob('PX*.pkl')):
        try:
            out.append(pickle.load(open(f, 'rb')))
        except Exception as e:
            print("bad", f, e)
    out.sort(key=lambda d: (d['expiry'], d['series']))
    return out


def risk_step(pct, prices, stage, zero_threshold=0):
    """Mirror strategies/expiry_options/risk.py."""
    stage = max(stage, 2 if pct >= 30 else 1 if pct >= 10 else 0)
    if min(prices) <= zero_threshold:
        return "单腿归零", stage
    if pct <= -50 or pct >= 80:
        return ("止损" if pct < 0 else "止盈"), stage
    if stage and pct <= (2 if stage == 1 else 0):
        return "阶段回撤", stage
    return None, stage


def price_path(d, legs, entry_date):
    k1 = d['k1']
    a = k1[legs[0]][['dt', 'close', 'volume']].rename(columns={'close': 'c', 'volume': 'vc'})
    b = k1[legs[1]][['dt', 'close', 'volume']].rename(columns={'close': 'p', 'volume': 'vp'})
    px = a.merge(b, on='dt', how='inner').sort_values('dt').reset_index(drop=True)
    start = pd.Timestamp(f"{entry_date} 09:00:00", tz=TZ)
    return px[px['dt'] >= start].reset_index(drop=True)


def entry_bars(d):
    ent = {}
    entry_date = d['entry_date']
    for s, df in d['k1'].items():
        b = df[(df['dt'].dt.strftime('%Y-%m-%d') == entry_date) & (df['dt'].dt.strftime('%H:%M') == '09:00')]
        if len(b):
            ent[s] = b.iloc[0]
    return ent


def pick_legs(d):
    S = d['S']; strikes = d['strikes']
    if S is None or S <= 0:
        return None, None, None, None
    cc, pp = [], []
    for s, b in entry_bars(d).items():
        kind, K = strikes[s]
        price = float(b['close'])
        if not (10 < price < 100):
            continue
        if kind == 'C' and K > S:
            cc.append((price, s, K))
        if kind == 'P' and K < S:
            pp.append((price, s, K))
    if not cc or not pp:
        return None, None, cc, pp
    return max(cc), max(pp), cc, pp


def simulate(d, zero_threshold=0):
    S = d['S']; tick = d['tick']; strikes = d['strikes']; k1 = d['k1']
    entry_date = d['entry_date']; expiry = d['expiry']
    res = dict(series=d['series'], expiry=expiry, entry_date=entry_date, S=S, fut=d['fut'],
               tick=tick, mult=d['mult'], parity=d.get('parity'))
    if S is None or S <= 0:
        res['status'] = 'no_underlying'
        return res
    call, put, cc, pp = pick_legs(d)
    if call is None:
        res['status'] = 'no_legs'
        return res
    legs = [call[1], put[1]]
    entry_sum = round(call[0] + put[0], 6)
    res.update(status='ok', call=call[1], put=put[1], call_strike=call[2], put_strike=put[2],
               call_px=call[0], put_px=put[0], entry_sum=entry_sum)
    px = price_path(d, legs, entry_date)
    if not len(px):
        res['status'] = 'no_bars'
        return res
    stage = 0; reason = None; exit_row = None
    max_pct = -1e9; min_pct = 1e9
    zero_hit = None; zero_hit_zero = None
    for i in range(1, len(px)):
        row = px.iloc[i]
        prices = [float(row['c']), float(row['p'])]
        pct = round(100 * (entry_sum - sum(prices)) / entry_sum, 6)
        max_pct = max(max_pct, pct); min_pct = min(min_pct, pct)
        if zero_hit is None and min(prices) <= tick + 1e-9:
            zero_hit = (str(row['dt']), prices, pct)
        if zero_hit_zero is None and min(prices) == 0:
            zero_hit_zero = (str(row['dt']), prices, pct)
        r, stage = risk_step(pct, prices, stage, zero_threshold)
        if r:
            reason = r; exit_row = (row, pct, stage, i); break
    last = px.iloc[-1]
    res.update(max_pct=round(max_pct, 2), min_pct=round(min_pct, 2),
               last_dt=str(last['dt']), last_px=[float(last['c']), float(last['p'])],
               last_pct=round(100 * (entry_sum - last['c'] - last['p']) / entry_sum, 2),
               bars=len(px), zero_hit=zero_hit, zero_hit_zero=zero_hit_zero)
    fd = d.get('fd'); ST = None
    if fd is not None and len(fd):
        m = fd[fd['date'].astype(str) == expiry]
        if len(m):
            ST = float(m['close'].iloc[0])
    res['S_expiry'] = ST
    if ST is not None:
        cv = max(0.0, ST - call[2]); pv = max(0.0, put[2] - ST)
        res['expiry_value'] = [round(cv, 2), round(pv, 2)]
        res['expiry_pct'] = round(100 * (entry_sum - cv - pv) / entry_sum, 2)
        res['legs_expired_worthless'] = [cv == 0, pv == 0]
        res['underlying_move'] = round(100 * (ST / S - 1), 2)
    if reason:
        row, pct, stage, idx = exit_row
        prices = [float(row['c']), float(row['p'])]
        res.update(trigger=reason, trigger_dt=str(row['dt']), trigger_px=prices,
                   trigger_pct=round(pct, 2), stage=stage)
        fill_entry = entry_sum - 2 * tick
        fill_exit = sum(prices) + 2 * tick
        res['realized_pct'] = round(100 * (fill_entry - fill_exit) / fill_entry, 2)
        res['realized_points'] = round(fill_entry - fill_exit, 2)
        def leg_fill(col, vol):
            c = float(px.iloc[idx][col])
            if idx == 0:
                return c
            prev = float(px.iloc[idx - 1][col])
            if prev > 0 and c / prev > 3.0:
                # 向上异常价（如 1 手错价）：取随后有成交且价格回落的 K 线收盘
                for j in range(idx + 1, min(len(px), idx + 120)):
                    r = px.iloc[j]
                    if float(r[vol]) > 0 and float(r[col]) < 1.5 * prev:
                        return float(r[col])
                for j in range(idx + 1, min(len(px), idx + 120)):
                    r = px.iloc[j]
                    if float(r[vol]) > 0:
                        return float(r[col])
            return c
        fill_c = leg_fill('c', 'vc')
        fill_p = leg_fill('p', 'vp')
        fill_exit2 = fill_c + fill_p + 2 * tick
        res['realized_pct_next'] = round(100 * (fill_entry - fill_exit2) / fill_entry, 2)
        res['realized_points_next'] = round(fill_entry - fill_exit2, 2)
        prev = px.iloc[idx - 1]
        res['spike'] = max(prices[0] / max(1e-9, float(prev['c'])), prices[1] / max(1e-9, float(prev['p']))) > 3.0
        res['next_px'] = [fill_c, fill_p]
    else:
        mtm = res.get('expiry_pct') if res.get('expiry_pct') is not None else res['last_pct']
        pts = round(entry_sum - sum(res.get('expiry_value', [last['c'], last['p']])), 2)
        res.update(trigger='到期未触发', trigger_dt=str(last['dt']), trigger_px=res['last_px'],
                   trigger_pct=res['last_pct'], stage=stage,
                   realized_pct=mtm, realized_pct_next=mtm,
                   realized_points=pts, realized_points_next=pts)
    return res


if __name__ == '__main__':
    rows = []
    for d in load_series():
        r = simulate(d)
        rows.append(r)
        print(r['series'], r.get('status'), r.get('trigger'), r.get('trigger_pct'), r.get('realized_pct'),
              r.get('realized_pct_next'), r.get('spike'), r.get('call'), r.get('put'), r.get('entry_sum'))
    pickle.dump(rows, open('/workspace/.px_analysis/results.pkl', 'wb'))
    print("total", len(rows), "ok", sum(1 for r in rows if r.get('status') == 'ok'))
