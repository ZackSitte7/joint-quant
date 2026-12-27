import json, re, time, pickle, sys
from datetime import datetime, timezone, timedelta, date
from pathlib import Path
from cryptography.fernet import Fernet
from tqsdk import TqApi, TqAuth
import pandas as pd

def log(*a): print(*a, flush=True)
ROOT = Path('/workspace/.px_analysis')
key = open('/workspace/Quant.key').read().strip()
p = json.loads(Fernet(key).decrypt(open('/workspace/config/simulation.enc', 'rb').read()))
USER, PWD = p['TQSDK_USERNAME'], p['TQSDK_PASSWORD']
TZ = timezone(timedelta(hours=8))
OUT = ROOT / 'cache'; OUT.mkdir(parents=True, exist_ok=True)
ALL_SERIES = ['PX405','PX406','PX407','PX408','PX409','PX410','PX411','PX412',
              'PX501','PX502','PX503','PX504','PX505','PX506','PX507','PX508','PX509','PX510','PX511','PX512',
              'PX601','PX602','PX603','PX604','PX605','PX606','PX607','PX608','PX609','PX610','PX611','PX612',
              'PX701','PX702']
SERIES = sys.argv[1:] or ALL_SERIES

def connect():
    return TqApi(auth=TqAuth(USER, PWD), disable_print=True)

def kline(api, sym, dur, length):
    df = api.get_kline_serial(sym, dur, length)
    n = 0
    while n < 60 and not (len(df) and ((df['datetime'].iloc[0] > 0) if dur < 86400 else (df['datetime'].iloc[-1] > 0))):
        api.wait_update(deadline=time.time() + 0.2); n += 1
    df = df.copy()
    df['dt'] = [datetime.fromtimestamp(x / 1e9, TZ) for x in df['datetime']]
    return df

HOL = set()
for start, end in [("2026-01-01",3), ("2026-02-15",23), ("2026-04-04",6), ("2026-05-01",5), ("2026-06-19",21),
                   ("2026-09-25",27), ("2026-10-01",7), ("2027-01-01",3), ("2027-02-05",13), ("2027-04-03",5),
                   ("2027-05-01",5), ("2027-06-09",9), ("2027-09-15",15), ("2027-10-01",7)]:
    f = date.fromisoformat(start)
    HOL.update(f.replace(day=i) for i in range(f.day, end + 1))

def project_schedule(expiry):
    d = expiry
    for _ in range(3):
        d -= timedelta(days=1)
        while not (d.weekday() < 5 and d not in HOL):
            d -= timedelta(days=1)
    return d

api = connect()
catalog = {}
try:
    syms = [s for s in api.query_quotes(ins_class="OPTION", exchange_id="CZCE", expired=True) if s.upper().startswith("CZCE.PX")]
    act = [s for s in api.query_quotes(ins_class="OPTION", exchange_id="CZCE", expired=False) if s.upper().startswith("CZCE.PX")]
    for s in syms + act:
        m = re.match(r"CZCE\.(PX\d+)[CP](\d+)$", s)
        if m:
            catalog.setdefault(m.group(1), []).append(s)
finally:
    api.close()

for series in SERIES:
    out = OUT / f"{series}.pkl"
    if out.exists():
        log("skip", series); continue
    t0 = time.time()
    opt_syms = sorted(catalog.get(series, []))
    if not opt_syms:
        log("no options for", series); continue
    api = connect()
    try:
        meta = api.query_symbol_info(opt_syms)
        fut = meta['underlying_symbol'].iloc[0]
        expiry_dt = datetime.fromtimestamp(meta['expire_datetime'].iloc[0], TZ)
        expiry = expiry_dt.date()
        tick = float(meta['price_tick'].iloc[0]); mult = float(meta['volume_multiple'].iloc[0])
        strikes = {}
        for r in meta.itertuples():
            kind = 'C' if str(r.option_class).upper().startswith('C') else 'P'
            strikes[r.instrument_id] = (kind, float(r.strike_price))
        fd = kline(api, fut, 86400, 400)
        fd = fd[fd['datetime'] > 0].copy()
        fd['date'] = [d.date() for d in fd['dt']]
        trade_days = sorted(fd['date'].unique())
        prior = [d for d in trade_days if d < expiry]
        if expiry < date(2026, 12, 27) and len(prior) >= 3:
            entry_date = prior[-3]; entry_src = 'futures_daily'
        else:
            entry_date = project_schedule(expiry); entry_src = 'calendar'
        S = None
        try:
            f1 = kline(api, fut, 60, 8964)
            if len(f1) and f1['dt'].iloc[0].date() <= entry_date:
                fb = f1[(f1['dt'].dt.date == entry_date) & (f1['dt'].dt.strftime('%H:%M') == '09:00')]
                if len(fb):
                    S = float(fb['close'].iloc[0])
        except Exception as e:
            log("fut 1m err", series, e)
        if S is None:
            bar = fd[fd['date'] == entry_date]
            if not len(bar):
                bar = fd[fd['date'] <= entry_date].tail(1)
            S_approx = float(bar['close'].iloc[0]) if len(bar) else None
        else:
            S_approx = S
        if S_approx is None:
            log("no approx S", series); continue
        # 1m klines for options within +-8% of S_approx (covers near-ATM parity pairs & OTM candidates)
        fetch_set = [s for s, (kind, k) in strikes.items() if abs(k / S_approx - 1) <= 0.08]
        k1 = {}
        for s in sorted(fetch_set):
            k1[s] = kline(api, s, 60, 3000)
        # parity S from near-ATM pairs at entry 09:00 (only needed if futures 1m not covering)
        parity = {}
        if S is None:
            by_strike = {}
            for s, d in k1.items():
                kind, k = strikes[s]
                bar = d[(d['dt'].dt.date == entry_date) & (d['dt'].dt.strftime('%H:%M') == '09:00')]
                if not len(bar): continue
                by_strike.setdefault(k, {})[kind] = float(bar['close'].iloc[0])
            fs = []
            for K, v in sorted(by_strike.items()):
                if 'C' in v and 'P' in v and v['C'] > 0 and v['P'] > 0:
                    fs.append((abs(v['C'] - v['P']), K + v['C'] - v['P'], K, v['C'], v['P']))
            if fs:
                fs.sort()
                S = float(fs[0][1])
                parity = dict(used=[(f[2], f[3], f[4], round(f[1], 1)) for f in fs[:5]])
        trim = {}
        for s, d in k1.items():
            trim[s] = d[d['dt'].dt.date >= entry_date][['dt', 'open', 'high', 'low', 'close', 'volume', 'open_oi', 'close_oi']].reset_index(drop=True)
        pickle.dump(dict(series=series, fut=fut, expiry=str(expiry), expiry_dt=str(expiry_dt), tick=tick, mult=mult,
                         strikes=strikes, entry_date=str(entry_date), entry_src=entry_src, S=S, S_approx=S_approx,
                         parity=parity, k1=trim, fd=fd[['date','open','high','low','close','volume']],
                         opt_syms=opt_syms), open(out, 'wb'))
        log(series, "expiry", expiry, "entry", entry_date, entry_src, "S", S, "S_approx", S_approx,
            "k1", len(trim), "parity", parity.get('used', [])[:1], "took", round(time.time() - t0, 1))
    except Exception as e:
        log("ERR", series, type(e).__name__, e)
    finally:
        api.close()
log("DONE", SERIES)
