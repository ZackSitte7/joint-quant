"""Read-only Structure Reminder catalog. Never accept a remote URL from the browser."""
import json
import re
from math import isfinite
from pathlib import Path
from threading import Lock
from time import monotonic
from urllib.parse import urlencode
from urllib.request import build_opener, ProxyHandler

from flask import Blueprint, jsonify, request

catalog = Blueprint("catalog", __name__, url_prefix="/api/catalog")
BASE = "http://127.0.0.1:5351/api/"
CACHE = Path(__file__).parents[1] / ".local" / "catalog"
IDENT = re.compile(r"(?:SHFE|INE|DCE|CZCE|CFFEX|GFEX)\.[A-Za-z]+\d{3,4}(?:-?[CP]-?\d+(?:\.\d+)?)?")
lock = Lock()
memory = {}


def fetch(path, **params):
    url = BASE + path + "?" + urlencode(params, doseq=True)
    with build_opener(ProxyHandler({})).open(url, timeout=8) as response:
        data = json.load(response)
    if not data.get("ok"):
        raise ValueError("catalog not ready")
    return data


def cached(key, loader, ttl=60):
    with lock:
        if key in memory and monotonic()-memory[key][0] < ttl:
            return memory[key][1], False
    file = CACHE / (key+".json")
    try:
        result = loader()
    except (OSError, ValueError, KeyError):
        if not file.exists():
            raise
        return json.loads(file.read_text(encoding="utf8")), True
    with lock:
        memory[key] = monotonic(), result
        try:
            CACHE.mkdir(exist_ok=True, parents=True)
            file.write_text(json.dumps(result,ensure_ascii=False),encoding="utf8")
        except OSError:
            pass
    return result, False


@catalog.errorhandler(OSError)
@catalog.errorhandler(ValueError)
@catalog.errorhandler(KeyError)
def unavailable(error):
    return jsonify(error="合约目录暂不可用，请检查 5351 服务后重试"), 503


@catalog.get("/products")
def products():
    items, stale = cached("products", lambda:fetch("main-contracts")["contracts"],300)
    return jsonify(items=items, cached=stale)


@catalog.get("/contracts")
def contracts():
    code = request.args.get("code","")
    if not re.fullmatch("[A-Za-z]{1,6}", code):
        return jsonify(error="无效品种"),400
    rows, stale = cached("product-"+code.lower(),lambda:fetch("contracts",q=code)["contracts"])
    return jsonify(items=rows,cached=stale)


@catalog.get("/volume")
def volume():
    symbol = request.args.get("symbol","")
    if not IDENT.fullmatch(symbol):
        return jsonify(error="无效月份"),400
    data = fetch("option-quotes",underlying=symbol)
    return jsonify(quotes=data["quotes"])


@catalog.get("/specs")
def specs():
    codes = list(dict.fromkeys(request.args.getlist("symbol")))
    if not 1 <= len(codes) <= 40 or not all(IDENT.fullmatch(x) for x in codes):
        return jsonify(error="无效合约"),400
    def load():
        rows = fetch("contract-specs",symbol=codes)["specs"]
        if any(not all(isfinite(rows[x][k]) and rows[x][k]>0 for k in ("price_tick","volume_multiple")) for x in codes):
            raise ValueError()
        return rows
    import hashlib
    key = hashlib.sha256(",".join(codes).encode()).hexdigest()
    data,stale = cached(key,load,3600)
    return jsonify(specs=data,cached=stale)
