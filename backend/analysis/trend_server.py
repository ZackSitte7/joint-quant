"""独立的主力期货收盘趋势观察服务。"""
import json
import math
import os
import threading
import time
from collections import deque
from pathlib import Path

from dotenv import load_dotenv
from flask import Flask, redirect, render_template_string, request

import sys
sys.path.insert(0, str(Path(__file__).resolve().parent))
from engine import ENV_PATH

app = Flask(__name__)
rules_file = Path(__file__).parent / "data" / "trend_rules.json"
defaults = dict(minutes=5, bars=6, percent=2.0, streak=3, mode="all")
rules = json.loads(rules_file.read_text()) if rules_file.exists() else defaults.copy()
events = deque(maxlen=300)
lock = threading.Lock()
status = "等待启动"
chart_symbol = ""
chart_candles = []


def direction(rows, rule):
    recent = rows.iloc[-rule["bars"]:]
    candles = rows.iloc[-rule["streak"]:]
    change = 100 * (recent.close.iloc[-1] / recent.open.iloc[0] - 1)
    for sign in (1, -1):
        amplitude = sign * change >= rule["percent"]
        same = ((candles.close - candles.open) * sign > 0).all()
        if (amplitude and same) if rule["mode"] == "all" else (amplitude or same):
            return sign, change
    return 0, change


def run():
    global status, chart_symbol, chart_candles
    from tqsdk import TqApi, TqAuth
    load_dotenv(ENV_PATH)
    while True:
        if not rules.get("enabled", True):
            status = "扫描已关闭"
            time.sleep(.25)
            continue
        try:
            with TqApi(auth=TqAuth(os.environ["TQSDK_USERNAME"], os.environ["TQSDK_PASSWORD"]), disable_print=True) as api:
                mains = api.query_quotes(ins_class="CONT")
                quotes = api.get_quote_list(mains)
                series, last, active = {}, {}, {}
                current = dict(rules)
                while current == rules:
                    api.wait_update(deadline=time.time()+1)
                    for q in quotes:
                        symbol = q.underlying_symbol
                        if not symbol:
                            continue
                        if symbol not in series:
                            series[symbol] = api.get_kline_serial(symbol, current["minutes"]*60,
                                data_length=max(current["bars"], current["streak"], 60)+1)
                        rows = series[symbol].iloc[:-1]
                        stamp = int(rows.datetime.iloc[-1])
                        if stamp <= 0 or rows.datetime.iloc[0] <= 0 or last.get(symbol) == stamp:
                            continue
                        with lock:
                            if not chart_symbol or symbol == chart_symbol:
                                chart_symbol = symbol
                                chart_candles = [[float(r.open), float(r.close), float(r.high), float(r.low)]
                                                 for r in rows.itertuples() if r.datetime > 0 and all(math.isfinite(float(v)) for v in (r.open, r.close, r.high, r.low))][-60:]
                        sign, change = direction(rows, current)
                        if symbol in last and sign and active.get(symbol) != sign:
                            with lock:
                                events.appendleft((time.strftime("%H:%M:%S"),symbol,"上涨" if sign>0 else "下跌",f"{change:+.2f}%"))
                        last[symbol], active[symbol] = stamp, sign
                    status = f"已加载 {len(series)} 个主力合约"
        except Exception as exc:
            status = f"行情连接待恢复 · {type(exc).__name__}"
            time.sleep(5)


PAGE = """<!doctype html><meta charset=utf-8><title>Lg · 全市场趋势</title>
<style>body{background:#f3f1ec;color:#2e2a24;font:16px system-ui;margin:4vw auto;max-width:880px}main{background:#fbfaf7;padding:24px}form{display:flex;flex-wrap:wrap;gap:14px;align-items:end}label{display:grid;gap:5px}input,select,button{font:inherit;padding:7px;width:100px}button{background:#806328;color:white;border:0}td,th{padding:8px 20px;text-align:left;border-bottom:1px solid #dad4c8}</style>
<h1>全市场趋势</h1><p id=status>{{status}}</p><main><form method=post>
{% for key,name in [('minutes','周期（分钟）'),('bars','观察根数'),('percent','涨跌幅（%）'),('streak','连续同向根数')] %}<label>{{name}}<input required type=number step=any name={{key}} value={{rules[key]}}></label>{% endfor %}
<select name=mode><option value=all>全部满足</option><option value=any {{'selected' if rules.mode=='any'}}>任一满足</option></select><button>保存规则</button></form><h2>收盘提醒</h2><table><thead><tr><th>发现时间<th>主力合约<th>方向<th>累计涨跌</thead><tbody id=rows></tbody></table></main>
<script>async function refresh(){try{const d=await(await fetch('/state')).json();statusEl.textContent=d.status;rows.replaceChildren(...d.events.map(r=>{let tr=document.createElement('tr');r.forEach(x=>tr.insertCell().textContent=x);return tr}))}catch{statusEl.textContent='趋势服务连接中断'}}const statusEl=document.querySelector('#status');refresh();setInterval(refresh,3000)</script>"""


@app.route("/", methods=["GET","POST"])
def index():
    global rules
    if request.method == "POST":
        try:
            if "enabled" in request.form:
                flag = request.form["enabled"]
                if flag not in ("true","false"):
                    raise ValueError
                new = {**rules, "enabled": flag == "true"}
            else:
                new = {k:int(request.form[k]) for k in ("minutes","bars","streak")}
                new.update(enabled=rules.get("enabled", True),percent=float(request.form["percent"]),mode=request.form["mode"])
            if (new["minutes"] not in (1,3,5,10,15,30,60) or not all(1<=new[k]<=500 for k in ("bars","streak"))
                or not math.isfinite(new["percent"]) or new["percent"]<=0 or new["mode"] not in ("all","any")):
                raise ValueError
        except (KeyError,ValueError):
            return "请检查周期、根数和正数涨跌幅",400
        with lock:
            rules_file.parent.mkdir(exist_ok=True)
            tmp=rules_file.with_suffix(".tmp")
            tmp.write_text(json.dumps(new))
            tmp.replace(rules_file)
            rules=new
        return redirect("/")
    return render_template_string(PAGE,rules=rules,status=status)


@app.get("/state")
def state():
    with lock:
        return dict(status=status,events=list(events),symbol=chart_symbol,candles=list(chart_candles),rules=rules)


if __name__=="__main__":
    threading.Thread(target=run,daemon=True).start()
    app.run(host="127.0.0.1",port=5341,use_reloader=False)
