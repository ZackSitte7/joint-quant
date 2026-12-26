"""浏览行情使用独立线程和只读连接。按需加载正在浏览的品种。"""
import math
import os
import re
import threading
import time

from dotenv import load_dotenv
from engine import ENV_PATH, catalog

lock = threading.Lock()
worker = None
wanted = set()
rows = {}
products = {r["code"].lower(): r for r in catalog()}
status = "正在加载合约目录"


def lookup(query, code):
    global worker
    query, code = query.strip().lower(), code.lower()
    with lock:
        if worker is None or not worker.is_alive():
            worker = threading.Thread(target=run, daemon=True)
            worker.start()
        match = re.match(r"[a-z]+", query.split(".")[-1])
        for candidate in (code, match.group() if match else "", *(k for k,v in products.items() if query and query == v["name"])):
            if candidate in products:
                wanted.add(candidate)
        result = [v.copy() for v in rows.values() if (not code or v["code"] == code)
                  and (not query or query in (v["symbol"]+" "+v["name"]).lower())]
        return dict(status=status, products=list(products.values()), rows=(result[:500] if query and not code else result) if query or code else [])


def run():
    global status
    from tqsdk import TqApi, TqAuth
    try:
        load_dotenv(ENV_PATH)
        with TqApi(auth=TqAuth(os.environ["TQSDK_USERNAME"],os.environ["TQSDK_PASSWORD"]),disable_print=True) as api:
            mains=set(api.query_cont_quotes())
            symbols=list(api.query_quotes(ins_class="FUTURE",expired=False))+list(api.query_quotes(ins_class="OPTION",expired=False))
            groups={}
            with lock:
                for symbol in symbols:
                    exchange, name=symbol.split(".",1)
                    m=re.match(r"([A-Za-z]+)(\d{3,4})(?:-?([CP])-?)?",name,re.I)
                    if not m or m[1].lower() not in products: continue
                    code=m[1].lower()
                    groups.setdefault(code,[]).append(symbol)
                    rows[symbol]=dict(symbol=symbol,code=code,name=products[code]["name"],month=m[2],kind=(m[3] or "期货").upper(),volume=None,change=None)
            quotes=dict(zip(sorted(mains),api.get_quote_list(sorted(mains))))
            while True:
                with lock:
                    requested=set(wanted)
                batch=[s for k in sorted(requested) for s in groups.get(k,[]) if s not in quotes][:80]
                if batch: quotes.update(zip(batch,api.get_quote_list(batch)))
                api.wait_update(deadline=time.time()+1)
                with lock:
                    for sym,q in quotes.items():
                        if sym not in rows: continue
                        delta=(q.last_price/q.pre_settlement-1)*100 if q.pre_settlement>0 else math.nan
                        row=rows[sym]
                        row.update(change=delta if math.isfinite(delta) else None,volume=int(q.volume) if math.isfinite(q.volume) else None)
                        if sym in mains: products[row["code"]]=dict(products[row["code"]],change=row["change"],volume=row["volume"])
                    status="行情更新中"
    except Exception as exc:
        with lock: status=f"目录连接失败 · {type(exc).__name__}"
        time.sleep(10)
