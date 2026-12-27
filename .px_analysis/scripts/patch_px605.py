import json, time, pickle
from datetime import datetime, timezone, timedelta
from cryptography.fernet import Fernet
from tqsdk import TqApi, TqAuth

def log(*a): print(*a, flush=True)
key = open('/workspace/Quant.key').read().strip()
p = json.loads(Fernet(key).decrypt(open('/workspace/config/simulation.enc', 'rb').read()))
TZ = timezone(timedelta(hours=8))
path = '/workspace/.px_analysis/cache/PX605.pkl'
d = pickle.load(open(path, 'rb'))
entry_date = d['entry_date']
extra = [s for s, (kind, k) in d['strikes'].items() if kind == 'C' and k > 10400 and s not in d['k1']]
log("extra:", extra)
api = TqApi(auth=TqAuth(p['TQSDK_USERNAME'], p['TQSDK_PASSWORD']), disable_print=True)
try:
    for s in extra:
        df = api.get_kline_serial(s, 60, 3000)
        n = 0
        while n < 60 and not (len(df) and df['datetime'].iloc[0] > 0):
            api.wait_update(deadline=time.time() + 0.2); n += 1
        df = df.copy()
        df['dt'] = [datetime.fromtimestamp(x / 1e9, TZ) for x in df['datetime']]
        df = df[df['dt'].dt.date >= datetime.fromisoformat(entry_date).date()]
        d['k1'][s] = df[['dt', 'open', 'high', 'low', 'close', 'volume', 'open_oi', 'close_oi']].reset_index(drop=True)
        b = df[(df['dt'].dt.strftime('%Y-%m-%d') == entry_date) & (df['dt'].dt.strftime('%H:%M') == '09:00')]
        log(s, "09:00:", b[['close', 'volume']].to_dict('records'))
finally:
    api.close()
pickle.dump(d, open(path, 'wb'))
log("patched PX605 with", len(extra))
