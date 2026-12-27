import pickle
from datetime import timezone, timedelta
from analyze import load_series, simulate, risk_step, pick_legs, price_path

TZ = timezone(timedelta(hours=8))


def deep_cycle(d):
    S = d['S']; tick = d['tick']; strikes = d['strikes']; entry_date = d['entry_date']
    out = dict(series=d['series'], expiry=d['expiry'], entry_date=entry_date, S=S, tick=tick, mult=d['mult'],
               fut=d['fut'])
    call, put, cc, pp = pick_legs(d)
    if call is None:
        out['status'] = 'no_legs'
        return out
    legs = [call[1], put[1]]
    entry_sum = round(call[0] + put[0], 6)
    px = price_path(d, legs, entry_date)
    out.update(status='ok', call=call[1], put=put[1], call_strike=call[2], put_strike=put[2],
               call_px=call[0], put_px=put[0], entry_sum=entry_sum, bars=len(px))
    stage = 0; trigger = None
    floor = tick
    first_floor = None
    min_prices = [1e9, 1e9]
    max_pct = -1e9; min_pct = 1e9
    pct_first = None
    for i in range(1, len(px)):
        row = px.iloc[i]
        prices = [float(row['c']), float(row['p'])]
        min_prices = [min(min_prices[0], prices[0]), min(min_prices[1], prices[1])]
        pct = round(100 * (entry_sum - sum(prices)) / entry_sum, 6)
        max_pct = max(max_pct, pct); min_pct = min(min_pct, pct)
        if first_floor is None and min(prices) <= floor + 1e-9:
            first_floor = dict(dt=str(row['dt']), prices=prices, pct=round(pct, 2),
                               leg='call' if prices[0] <= floor + 1e-9 else 'put',
                               other=prices[1] if prices[0] <= floor + 1e-9 else prices[0])
        r, stage = risk_step(pct, prices, stage, 0)
        if r and trigger is None:
            trigger = dict(reason=r, dt=str(row['dt']), prices=prices, pct=round(pct, 2), stage=stage)
            break
    out.update(min_px=[round(min_prices[0], 2), round(min_prices[1], 2)],
               max_pct=round(max_pct, 2), min_pct=round(min_pct, 2),
               first_floor=first_floor, trigger=trigger,
               last_dt=str(px.iloc[-1]['dt']), last_px=[float(px.iloc[-1]['c']), float(px.iloc[-1]['p'])])
    fd = d.get('fd'); ST = None
    if fd is not None and len(fd):
        m = fd[fd['date'].astype(str) == d['expiry']]
        if len(m): ST = float(m['close'].iloc[0])
    out['S_expiry'] = ST
    if ST is not None:
        cv = max(0.0, ST - call[2]); pv = max(0.0, put[2] - ST)
        out['expiry_value'] = [round(cv, 2), round(pv, 2)]
        out['expiry_pct'] = round(100 * (entry_sum - cv - pv) / entry_sum, 2)
        out['legs_worthless'] = [cv == 0, pv == 0]
        out['underlying_move'] = round(100 * (ST / S - 1), 2)
    res05 = simulate(d, zero_threshold=floor)
    out['cf_floor'] = dict(trigger=res05.get('trigger'), trigger_pct=res05.get('trigger_pct'),
                           realized_pct=res05.get('realized_pct_next'), trigger_dt=res05.get('trigger_dt'))
    out['hold_pct'] = out.get('expiry_pct')
    return out


if __name__ == '__main__':
    rows = [deep_cycle(d) for d in load_series()]
    pickle.dump(rows, open('/workspace/.px_analysis/deep.pkl', 'wb'))
    ok = [r for r in rows if r.get('status') == 'ok']
    print("cycles", len(rows), "ok", len(ok))
    for r in ok:
        ff = r['first_floor']
        tr = r['trigger']
        print(f"{r['series']} exp={r['expiry']} S={r['S']} entry={r['entry_sum']} "
              f"trig={tr['reason'] if tr else None}@{tr['pct'] if tr else None} "
              f"minpx={r['min_px']} floor={'Y@'+ff['dt'][5:16]+' pct='+str(ff['pct'])+' '+ff['leg'] if ff else 'N'} "
              f"exp_pct={r.get('expiry_pct')} cf05={r['cf_floor'].get('trigger')}@{r['cf_floor'].get('trigger_pct')}")
