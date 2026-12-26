"""Read-only workspace assets and chart data for the Baseline frontend."""
from datetime import datetime, timezone, timedelta
from pathlib import Path
from urllib.request import build_opener, ProxyHandler
from urllib.error import HTTPError
from flask import Blueprint, abort, jsonify, request, send_from_directory, Response
from contracts.contract_catalog import BASE, IDENT
import re
from market.chart_feed import bars

workspace = Blueprint("workspace", __name__)
LAB = Path(__file__).resolve().parents[2]
UI = LAB / "frontend" / "home"
calendar_data = None


@workspace.get("/Quant/baseline/<name>")
def asset(name):
    if not name.endswith((".html", ".css", ".js")):
        abort(404)
    return send_from_directory(UI, name)


@workspace.get("/Quant/charts/<name>")
@workspace.get("/Structure_analyse/spread/<name>")
def charts(name):
    if not name.endswith((".js", ".css")):
        abort(404)
    return send_from_directory(LAB / "frontend" / "charts", name)


@workspace.get("/Quant_windows/web/sounds/<name>")
def sounds(name):
    return send_from_directory(LAB / "frontend" / "web" / "sounds", name)


@workspace.get("/api/<resource>")
def chart_data(resource):
    if resource=="bars" and not any(k in request.args for k in ("from","to")) and request.args.get("period")!="0":
        return bars()
    if resource not in {"bars","reminders","status","product-names","main-contracts","contracts","option-quotes",
                        "contract-specs","contract-expiry","option-expiry","chart-subscriptions"}:
        abort(404)
    url = BASE + resource + "?" + request.query_string.decode("ascii")
    try:
        with build_opener(ProxyHandler({})).open(url, timeout=30) as remote:
            return Response(remote.read(), mimetype="application/json")
    except HTTPError as exc:
        return Response(exc.read(), status=exc.code, mimetype="application/json")
    except OSError:
        return jsonify(ok=False, error="图表服务 5351 未连接"),503


@workspace.get("/api/expiries")
def expiries():
    if calendar_data is None:
        return jsonify(ready=False,direct_charts=True)
    return jsonify(ready=True,direct_charts=True,groups=calendar_data)


async def load_calendar(api, codes):
    global calendar_data
    # Group listed strikes by option series before looking up expiration metadata.
    groups = {}
    for code in sorted(codes):
        if IDENT.fullmatch(code):
            m = re.fullmatch(r"(.+?\d{3,4})-?([CP])-?([\d.]+)",code)
            if m:
                groups.setdefault(m[1],[]).append([code,m[2],float(m[3])])
    rows = []
    series = list(groups.items())
    for i in range(0,len(series),60):
        batch = series[i:i+60]
        table = await api.query_symbol_info([options[0][0] for _,options in batch])
        metadata = {r.instrument_id:r for r in table.itertuples()}
        for key,options in batch:
            info = metadata.get(options[0][0])
            if info is None or not info.expire_datetime > 0:
                continue
            expiry = datetime.fromtimestamp(info.expire_datetime,timezone(timedelta(hours=8))).date()
            underlying = info.underlying_symbol
            if underlying not in codes:
                underlying = key if key in codes else None
            rows.append(dict(series=key, underlying=underlying,expiry=str(expiry),options=options))
    from expiry_options.entry import schedule
    for row in rows:
        row["open_at"] = schedule(row)
    calendar_data = rows


