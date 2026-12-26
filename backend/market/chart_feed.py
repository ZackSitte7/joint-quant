"""Share live TQ serials with the UI without blocking quote or order submission."""
from concurrent.futures import Future, TimeoutError
from math import isfinite
from queue import Queue, Empty, Full
from time import time
from flask import request, jsonify
from contracts.contract_catalog import IDENT

requests = Queue(32)
PERIODS = {60,120,180,300,600,900,1800,3600,14400,86400}


def bars():
    args = request.args
    symbol = args.get("symbol","")
    period = args.get("period",60,type=int)
    if not IDENT.fullmatch(symbol) or period not in PERIODS:
        return jsonify(ok=False,error="无效合约或周期"),400
    days = max(1/24,min(365,args.get("days",3.,type=float)))
    since = max(time()-days*86400,args.get("since",0.,type=float),args.get("after",0.,type=float))
    count = min(10000,max(300,int(days*86400/period)+1))
    result = Future()
    try:
        requests.put_nowait((symbol,period,count,since,result))
        rows,meta = result.result(timeout=9)
        return jsonify(ok=True,bars=rows,quote=meta,tq_count=len(rows),updated_at=int(time()),
                       history_status="天勤行情",data_note="" if rows else "当前区间暂无数据")
    except (TimeoutError,Full):
        result.cancel()
        return jsonify(ok=False,loading=True,error="正在读取天勤历史行情"),503
    except ValueError:
        return jsonify(ok=False,error="该合约暂时无法读取"),400


class ChartFeed:
    def __init__(self,api,codes):
        self.api,self.codes=api,codes
        self.tasks={}
        self.pending=[]

    async def subscribe(self,symbol,period,count):
        return self.api.get_kline_serial(symbol,period,data_length=count),self.api.get_quote(symbol)

    def pump(self):
        for _ in range(4):
            try:
                symbol,period,count,since,result=requests.get_nowait()
            except Empty:
                break
            if not result.set_running_or_notify_cancel():
                continue
            if symbol not in self.codes:
                result.set_exception(ValueError())
                continue
            key=(symbol,period,count)
            if key not in self.tasks:
                self.tasks[key]=self.api.create_task(self.subscribe(*key))
            self.pending.append((key,since,result,time()+9))
        waiting=[]
        for key,since,result,deadline in self.pending:
            if result.done() or time()>deadline:
                continue
            try:
                task=self.tasks[key]
                if not task.done() or not self.api.is_serial_ready(task.result()[0]):
                    waiting.append((key,since,result,deadline))
                    continue
                serial,q=task.result()
                sample=serial[serial.datetime>=int(since*1e9)]
                rows=[dict(ts=int(r.datetime)/1e9,open=r.open,close=r.close,high=r.high,low=r.low,
                           volume=int(r.volume),source="TQ") for r in sample.itertuples()
                      if all(isfinite(n) for n in (r.open,r.close,r.high,r.low,r.volume))]
                meta=dict(expired=bool(q.expired),price_tick=q.price_tick if q.price_tick>0 else None,
                          last_price=q.last_price if isfinite(q.last_price) else None,datetime=str(q.datetime))
                if not result.done():
                    result.set_result((rows,meta))
            except Exception:
                self.tasks.pop(key,None)
                if not result.done():
                    result.set_exception(ValueError())
        self.pending=waiting
