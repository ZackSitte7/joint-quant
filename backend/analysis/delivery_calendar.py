"""交易所公开合约日期，后台每日更新；失败保留缓存，不按自然日猜交割日。

字段来源：交易所业务参数公开接口；接口路径参考 AKShare 的 futures_contract_info_*。
只读取指定官方域名，不发送账户信息。
"""
import json
import re
import threading
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta
from runtime_store import write_json
from selection import TZ

EXCHANGES = ("SHFE", "INE", "DCE", "CZCE", "GFEX", "CFFEX")


def day(value):
    digits = re.sub(r"\D", "", str(value or ""))[:8]
    try:
        return datetime.strptime(digits, "%Y%m%d").date().isoformat()
    except ValueError:
        return None


def parse(exchange, rows, source):
    fields = {
        "SHFE": ("INSTRUMENTID", "EXPIREDATE", "STARTDELIVDATE", "ENDDELIVDATE"),
        "INE": ("INSTRUMENTID", "EXPIREDATE", "STARTDELIVDATE", "ENDDELIVDATE"),
        "DCE": ("contractId", "endTradeDate", None, "endDeliveryDate"),
        "GFEX": ("contractId", "endTradeDate", None, "endDeliveryDate0"),
        "CZCE": ("CtrCd", "LstTrdDt", None, "LstDlvryDt"),
        "CFFEX": ("INSTRUMENT_ID", "END_TRADING_DAY", None, None),
    }
    symbol_key, end_key, start_key, delivery_key = fields[exchange]
    result = []
    for raw in rows:
        code = str(raw.get(symbol_key) or "").strip()
        if not re.fullmatch(r"[A-Za-z]+\d+[A-Za-z0-9-]*", code):
            continue
        symbol = f"{exchange}.{code}"
        dates = [("最后交易日", day(raw.get(end_key))),
                 ("开始交割", day(raw.get(start_key)) if start_key else None),
                 ("最后交割", day(raw.get(delivery_key)) if delivery_key else None)]
        for kind, date in dates:
            if date:
                result.append({"symbol": symbol, "date": date, "kind": kind, "source": source})
        product = re.match(r"[A-Za-z]+", code).group(0).upper()
        if exchange == "CFFEX" and product in ("IF", "IH", "IC", "IM", "IO", "HO", "MO") and dates[0][1]:
            result.append({"symbol": symbol, "date": dates[0][1], "kind": "现金交割",
                           "source": source + "（中金所现金交割合约最后交易日结算规则）"})
        start, end = dates[1][1], dates[2][1]
        if start and end:
            result.append({"symbol": symbol, "date": start, "end_date": end, "kind": "交割期间", "source": source})
    return result


def fetch(exchange, date):
    compact = date.replace("-", "")
    payload = None
    if exchange in ("SHFE", "INE"):
        host = "www.shfe.com.cn" if exchange == "SHFE" else "www.ine.cn"
        url = f"https://{host}/data/busiparamdata/future/ContractBaseInfo{compact}.dat"
    elif exchange == "DCE":
        url = "http://www.dce.com.cn/dcereport/publicweb/tradepara/contractInfo"
        payload = json.dumps({"lang": "zh", "tradeType": "1", "varietyId": "all"}).encode()
    elif exchange == "GFEX":
        url = "http://www.gfex.com.cn/u/interfacesWebTtQueryContractInfo/loadList?variety=&trade_type=0"
        payload = b""
    elif exchange == "CZCE":
        url = f"https://www.czce.com.cn/cn/DFSStaticFiles/Future/{compact[:4]}/{compact}/FutureDataReferenceData.xml"
    else:
        url = f"http://www.cffex.com.cn/sj/jycs/{compact[:6]}/{compact[6:]}/index.xml"
    request = urllib.request.Request(url, data=payload, headers={"User-Agent": "Mozilla/5.0", "Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=5) as response:
        raw = response.read(8_000_001)
    if len(raw) > 8_000_000:
        raise ValueError("日历响应过大")
    if exchange in ("CZCE", "CFFEX"):
        root = ET.fromstring(raw)
        tag = "Contract" if exchange == "CZCE" else "INDEX"
        rows = [{f.tag: f.text for f in r} for r in root.findall('.//' + tag)]
    else:
        data = json.loads(raw)
        rows = data.get("ContractBaseInfo" if exchange in ("SHFE", "INE") else "data", [])
    result = parse(exchange, rows, url)
    if not result:
        raise ValueError("交易所未返回可识别的合约日期")
    return result


class DeliveryCalendar:
    def __init__(self, path):
        self.path, self.lock = path, threading.Lock()
        self.running, self.attempted = False, None
        self.errors = {}
        try:
            self.data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            self.data = {}

    def refresh(self):
        today = datetime.now(TZ).date().isoformat()
        with self.lock:
            if self.running or self.attempted == today:
                return
            self.running, self.attempted = True, today
        threading.Thread(target=self._run, args=(today,), daemon=True, name="delivery-calendar").start()

    def _run(self, today):
        try:
            for ex in EXCHANGES:
                if (self.data.get(ex) or {}).get("checked") == today:
                    continue
                error = ""
                for offset in range(7 if ex not in ("DCE", "GFEX") else 1):
                    date = (datetime.fromisoformat(today) - timedelta(days=offset)).date().isoformat()
                    try:
                        rows = fetch(ex, date)
                        with self.lock:
                            self.data[ex] = {"checked": today, "source_date": date, "rows": rows}
                            self.errors.pop(ex, None)
                        break
                    except Exception as exc:
                        error = str(exc)
                else:
                    with self.lock:
                        self.errors[ex] = error
            with self.lock:
                write_json(self.path, self.data)
        finally:
            with self.lock:
                self.running = False

    def view(self, today, trading_days=()):
        with self.lock:
            rows = [r for part in self.data.values() for r in part.get("rows", [])]
            for r in list(rows):
                if r['kind'] == '最后交易日' and re.match(r'^CFFEX\.(T|TF|TS|TL)\d', r['symbol']):
                    following = sorted(d for d in trading_days if d > r['date'])
                    if len(following) >= 3:
                        rows.append({**r, 'date': following[2], 'kind': '最后交割',
                                     'source': r['source'] + '（最后交易日后第三个交易日；天勤交易日历）'})
            incomplete = [ex for ex in EXCHANGES if ex not in self.data or ex in self.errors]
            dates = [r["date"] for r in rows if r["date"] > today]
            next_day = min(dates) if dates else None
            current = [r for r in rows if r["date"] == today or r.get("end_date") and r["date"] <= today <= r["end_date"]]
            return {"today": current, "next": [r for r in rows if r["date"] == next_day],
                    "loading": self.running, "missing": incomplete,
                    "sources": {ex: part.get("source_date") for ex, part in self.data.items()}}
