"""SimNow only. Persistent product switches, one execution per expiry series."""
from datetime import date, datetime, timedelta, timezone
from threading import RLock, Thread
from time import sleep
from pathlib import Path
import json


from flask import jsonify, request
from contracts.contract_catalog import fetch

from api import workspace
from .risk import risk
from .selection import choose
from .entry import schedule, product, next_open

TZ = timezone(timedelta(hours=8))
ROOT = Path(__file__).parents[2] / "backend" / ".local" / "expiry-jobs"
jobs = {}
enabled = set()
lock = RLock()


def set_enabled(key, on):
    updated = enabled | {key} if on else enabled - {key}
    folder = ROOT / "settings"
    folder.mkdir(parents=True, exist_ok=True)
    temp = folder / "products.tmp"
    temp.write_text(json.dumps(sorted(updated)), encoding="utf8")
    temp.replace(folder / "products.json")
    enabled.clear()
    enabled.update(updated)


def summary(group, now):
    series = group["series"]
    on = product(series) in enabled
    job = jobs.get(series,{})
    state = job.get("state","off")
    at = next_open(group, now)
    if state in ("missed","off"):
        state = ("armed" if on else "off") if at else "missed"
    else:
        at = job.get("at")
    return dict(enabled=on, state=state, at=at)


def scan(engine, now):
    # Only the scheduler can create an execution. Viewing a calendar never sends orders.
    minute = now.strftime("%Y-%m-%d %H:%M")
    if not enabled or minute[-5:] not in ("09:00","09:30"):
        return
    with lock:
        for group in workspace.calendar_data or []:
            series = group["series"]
            if product(series) not in enabled or next_open(group,now)!=minute:
                continue
            previous = jobs.get(series,{})
            if previous.get("state","off") not in ("off","missed"):
                continue
            job = dict(series=series,at=minute,state="armed",_lock=RLock())
            jobs[series] = job
            Thread(target=run,args=(job,engine),daemon=True).start()


def monitor(engine):
    while True:
        scan(engine, datetime.now(TZ))
        sleep(.5)


def preview(group, now=None):
    try:
        quotes = fetch("option-quotes", underlying=group["series"])["quotes"]
    except (OSError,ValueError):
        # A fresh 5351 process has no option chain until /contracts is queried.
        fetch("contracts",q=product(group["series"]).split(".")[1])
        quotes = fetch("option-quotes", underlying=group["series"])["quotes"]
    legs = choose(group, quotes)
    if now and legs:
        now = datetime.now(TZ)
        for code in [group["underlying"], *legs]:
            stamp = datetime.fromisoformat(quotes[code]["datetime"]).replace(tzinfo=TZ)
            if not -1 <= (now-stamp).total_seconds() < 8 or stamp.strftime("%Y-%m-%d %H:%M") != now.strftime("%Y-%m-%d %H:%M"):
                return []
    return legs


def save(job, **changes):
    ROOT.mkdir(exist_ok=True, parents=True)
    file = ROOT / (job["series"] + ".json")
    tmp = file.with_suffix(".tmp")
    tmp.write_text(json.dumps({k:v for k,v in {**job,**changes}.items() if not k.startswith("_")}, ensure_ascii=False), encoding="utf8")
    tmp.replace(file)
    job.update(changes)


def check_fills(job, engine, now):
    with engine.trade_lock:
        engine.track_changes()
    rows = [engine.journal.get(ref) for ref in job["refs"]]
    if any(not r or r["click_id"] != job["token"] for r in rows):
        save(job, state="review", note="会话变化，请核对两腿")
    elif all(r["fills"] for r in rows):
        opening = job["state"] == "opening"
        fills = [r["fills"][0] for r in rows]
        times = []
        for fill in fills:
            try:
                # Exchange wall clock, anchored to submission across trading-day labels.
                clock = datetime.strptime(str(fill["time"])[:8], "%H:%M:%S").time()
                stamp = datetime.combine(datetime.fromtimestamp(job["sent"],TZ).date(),clock,TZ)
                if abs(stamp.timestamp()-job["sent"])<60:
                    times.append(stamp.timestamp())
            except (ValueError, KeyError):
                pass
        mark = dict(ts=max(times,default=job["sent"]), price=sum(float(f["price"]) for f in fills), fills=fills)
        save(job, state="holding" if opening else "done",
             **{"entry" if opening else "exit":mark})
    elif any(r["status"] in ("reject","5","4") for r in rows) or now.timestamp()-job["sent"]>15:
        save(job, state="review", note="未确认双腿成交，请人工核对挂单和持仓")


def step(job, engine):
    now = datetime.now(TZ)
    minute = now.strftime("%Y-%m-%d %H:%M")
    if job["state"] not in ("armed","opening","holding","closing"):
        return
    if job["state"] in ("opening","closing"):
        return check_fills(job, engine, now)
    opening = job["state"] == "armed"
    if opening:
        if minute < job["at"]:
            return
        if minute > job["at"]:
            return save(job, state="missed", note="已过开盘首分钟，未补单")
        group = find(job["series"])
        if not group or next_open(group,now)!=job["at"]:
            return
        legs = preview(group, now)
        if not legs:
            job["note"]="等待有效开盘报价"
            return
    else:
        legs = job["legs"]
    if engine.subscribe_codes(legs):
        job["note"]="行情合约不可用"
        return
    symbols = [code.split(".")[1] for code in legs]
    books = [engine.books.get(s,{}) for s in symbols]
    if not engine.account_ready or not engine.trader or not engine.trader.online:
        job["note"]="等待账户同步"
        return
    if any(not b.get("stamp") or not 0 <= (datetime.now(TZ)-datetime.fromisoformat(b["stamp"]).replace(tzinfo=TZ)).total_seconds()<8 for b in books):
        job["note"]="等待两侧最新行情"
        return
    job["note"]=""
    if opening:
        if any(not 10 < b["last"] < 100 or b["stamp"][:16]!=job["at"] for b in books):
            return
    elif not job.get("reason"):
        if any(not b.get("valid_last") or b.get("last") is None for b in books):
            return
        old = job.get("stage",0)
        reason = risk(job,[b["last"] for b in books])
        if reason or old!=job["stage"]:
            save(job,reason=reason)
        if not reason:
            return
    depth = "bid" if opening else "ask"
    if not all(b.get(depth) for b in books):
        job["note"]="缺少对手一档"
        return
    prices = [b[depth][0][0] for b in books]
    with engine.app.app_context():
        if any(engine.quote_error(s,p) or not engine.valid_tick(s,p) for s,p in zip(symbols,prices)):
            return
        account = engine.live_account()
        # A previous trade may use different strikes from today's preview.
        scope = {code.split(".")[1] for code,_,_ in group["options"]} if opening else set(symbols)
        positions = [p for p in account.get("positions",[]) if p["symbol"] in scope and p["position"]]
        pending = any(r[0] in scope and r[4] in ("1","3","a") for r in account.get("orders",[]))
        pending |= any(r["symbol"] in scope and r["status"] in ("sent","1","3","a") for r in list(engine.journal.values()))
        if pending or (opening and positions) or (not opening and any(
                sum(p["position"]-p["frozen"] for p in positions if p["symbol"]==s and p["direction"]=="3")!=1 for s in symbols)):
            return save(job,state="review",note="持仓或挂单冲突，请人工核对")
        now = datetime.now(TZ)
        if opening and now.strftime("%Y-%m-%d %H:%M")!=job["at"]:
            return
        save(job, state="opening" if opening else "closing", legs=legs, sent=now.timestamp(),
             token="expiry-"+str(now.timestamp()), refs=[])
        for symbol, price in zip(symbols,prices):
            result = engine.app.make_response(engine.place_order(dict(symbol=symbol,price=price,lots=1,
                replace_ref=None,side="sell" if opening else "buy",mode="open" if opening else "close",click_id=job["token"])))
            if result.status_code!=200:
                return save(job,state="review",note=result.get_json()["error"]+"，请核对两腿")
            save(job,refs=job["refs"]+[result.get_json()["ref"]])


def find(series):
    return next((g for g in workspace.calendar_data or [] if g["series"]==series), None)


def run(job,engine):
    while job["state"] in ("armed","opening","holding","closing"):
        try:
            with job["_lock"]:
                if job["state"] in ("armed","opening","holding","closing"):
                    step(job,engine)
        except (OSError,ValueError,KeyError,TypeError,RuntimeError) as exc:
            if job["state"] in ("opening","closing"):
                job.update(state="review",note="委托状态未知，请人工核对")
            else:
                job["note"]="等待数据 · "+type(exc).__name__
        sleep(.5)


def install(engine):
    settings = ROOT / "settings" / "products.json"
    if settings.exists():
        enabled.update(json.loads(settings.read_text(encoding="utf8")))
    for file in ROOT.glob("*.json"):
        job=json.loads(file.read_text(encoding="utf8"))
        if job["state"] in ("opening","closing","holding","armed"):
            job.update(state="review",note="服务已重启，请核对账户并人工接管")
        jobs[job["series"]]=dict(job,_lock=RLock())

    Thread(target=monitor,args=(engine,),daemon=True).start()

    @engine.app.get("/api/expiry-switches")
    def switches():
        now = datetime.now(TZ)
        with lock:
            return jsonify(items={g["series"]:summary(g,now) for g in workspace.calendar_data or []})

    @engine.app.route("/api/expiry-plan", methods=["GET","POST"])
    def plan():
        series=request.args.get("series","")
        group=find(series)
        if not group:
            return jsonify(error="未找到到期月份"),404
        key=product(series)
        if request.method=="POST":
            if request.host!="127.0.0.1:5353" or request.headers.get("Origin")!=engine.ORIGIN:
                return jsonify(error="来源无效"),403
            action=(request.get_json(silent=True) or {}).get("action")
            with lock:
                job=jobs.get(series)
                if action in ("arm","stop"):
                    on = action=="arm"
                    if (key in enabled)==on:
                        return jsonify(error="策略开关已变化，请刷新"),409
                    if on and not engine.account_ready:
                        return jsonify(error="请先连接 SimNow 再启用"),409
                    set_enabled(key,on)
                    if not on:
                        for code, other in jobs.items():
                            if product(code)==key and other["state"]=="armed":
                                with other["_lock"]:
                                    if other["state"]=="armed":
                                        other.update(state="off",note="")
                elif action=="takeover" and job:
                    with job["_lock"]:
                        if job["state"]!="holding":
                            return jsonify(error="持仓状态已变化，请核对"),409
                        save(job,state="review",note="已停止自动管理")
                else:
                    return jsonify(error="状态已变化，请刷新"),409
        with lock:
            job=jobs.get(series,{})
            with job.get("_lock",lock):
                data={k:v for k,v in job.items() if not k.startswith("_")}
                data.update(summary(group,datetime.now(TZ)))
        at=data["at"]
        if request.args.get("brief")=="1":
            return jsonify(data)
        if not data.get("legs") and data["state"]=="armed" and datetime.now(TZ).strftime("%Y-%m-%d %H:%M")==at:
            return jsonify(data)
        if not data.get("legs"):
            try:
                data["legs"]=preview(group)
            except (ValueError,OSError,KeyError):
                data["note"]="行情目录暂不可用"
        return jsonify(data)
