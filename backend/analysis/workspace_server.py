"""完整图表工作台与趋势接口，运行于独立的 5341 服务。"""
import json
import time
import math
from datetime import datetime
from zoneinfo import ZoneInfo
import importlib.util
import sys
import threading
from collections import deque
from pathlib import Path

HERE = Path(__file__).resolve().parent
SOURCE = HERE.parents[1] / 'frontend' / 'charts'
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(SOURCE))
workspace = sys.modules.get('structure_workspace')
if workspace is None:
    spec = importlib.util.spec_from_file_location('structure_workspace', SOURCE / 'server.py')
    workspace = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(workspace)
standalone = bool(getattr(workspace, '_standalone_trend', False))
import trend_server
from flask import jsonify, request
from runtime_store import user_folder, write_json

app = workspace.app
layout_path = user_folder('data') / 'workspace_layout.json'
trend_history_path = (SOURCE / 'data' if standalone else user_folder('data')) / 'trend_history.jsonl'
trend_current = {}
trend_live_events = deque(maxlen=300)
trend_history_lock = threading.RLock()
trend_server.rules_file = (SOURCE / 'data' if standalone else user_folder('data')) / 'trend_rules.json'
if trend_server.rules_file.exists():
    trend_server.rules = json.loads(trend_server.rules_file.read_text(encoding='utf-8'))

@app.route('/api/workspace-layout', methods=['GET', 'POST'])
def layout():
    if request.method == 'POST':
        value = request.get_json()
        if not isinstance(value, dict) or not isinstance(value.get('pages'), list):
            return jsonify(error='布局格式无效'), 400
        write_json(layout_path, value)
        return jsonify(ok=True)
    return jsonify(json.loads(layout_path.read_text(encoding='utf-8')) if layout_path.exists() else None)

@app.get('/api/workspace-events')
def workspace_events():
    with workspace.reminder.LOCK:
        events = [dict(event) for event in workspace.reminder.events]
    try:
        layout = json.loads(layout_path.read_text(encoding='utf-8'))
        names = {page.get('id'): page.get('name') for page in layout.get('pages', [])}
        for event in events:
            event['page_name'] = names.get(event.get('page')) or '工作台'
    except (OSError, ValueError, TypeError):
        pass
    with trend_history_lock:
        for record in trend_live_events:
            events.append(dict(record, stamp=record['timestamp'], mode='trend',
                               change=f"{record['change']:+.2f}%"))
    return jsonify(events=events)

if not standalone:
    workspace.reminder.PATH = user_folder('data') / 'workspace_reminders.json'
    workspace.reminder.rules = {}
    if workspace.reminder.PATH.exists():
        workspace.reminder.rules = json.loads(workspace.reminder.PATH.read_text(encoding='utf-8'))

def workspace_index():
    html = (SOURCE / 'index.html').read_text(encoding='utf-8')
    if standalone:
        html = html.replace('<head>', '<head><script>window.STRUCTURE_STANDALONE_TREND=true;</script>', 1)
    if request.args.get('lg') and layout_path.exists():
        value = json.loads(layout_path.read_text(encoding='utf-8'))
        encoded = json.dumps(json.dumps(value, ensure_ascii=False)).replace('<', '\\u003c')
        script = '<script>localStorage.setItem("structure-reminder-v1",' + encoded + ');</script>'
        html = html.replace('<head>', '<head>' + script, 1) if '<head>' in html else script + html
    return html

app.view_functions['index'] = workspace_index


def trend_quote_price(quote):
    """播报时的最新报价；缺失时不猜测价格。"""
    try:
        price = float(quote.last_price)
        return price if math.isfinite(price) and price > 0 else None
    except (AttributeError, TypeError, ValueError):
        return None


def scan_trends():
    state = dict(quotes=None, quote_task=None, series={}, last={}, active={}, rules=None, index=0)
    def step():
        rule = dict(trend_server.rules)
        if not rule.get('enabled', True):
            return
        api = workspace.tq()
        if state['quotes'] is None:
            task = state['quote_task']
            if task is None:
                async def register_quotes():
                    symbols = await api.query_quotes(ins_class='CONT')
                    return await api.get_quote_list(symbols)
                state['quote_task'] = api.create_task(register_quotes())
                return
            if not task.done():
                return
            state['quote_task'] = None
            state['quotes'] = task.result()
        if state['rules'] != rule:
            state.update(rules=rule, series={}, last={}, active={})
        quotes = state['quotes']
        if not quotes:
            return
        quote = quotes[state['index'] % len(quotes)]
        state['index'] += 1
        symbol = quote.underlying_symbol
        if not symbol:
            return
        try:
            last, previous = float(quote.last_price), float(quote.pre_settlement)
            change_now = (last / previous - 1) * 100 if math.isfinite(last) and math.isfinite(previous) and previous > 0 else None
            with trend_history_lock:
                trend_current[symbol] = {'change': change_now, 'quote_time': str(quote.datetime or '')}
        except (ValueError, TypeError, AttributeError):
            pass
        if symbol not in state['series']:
            async def register_series():
                return api.get_kline_serial(symbol, rule['minutes']*60,
                    data_length=max(rule['bars'], rule['streak'])+1)
            state['series'][symbol] = api.create_task(register_series())
            return
        task = state['series'][symbol]
        if not task.done():
            return
        if task.cancelled() or task.exception() is not None:
            del state['series'][symbol]
        serial = task.result()
        if not api.is_serial_ready(serial):
            return
        rows = serial.iloc[:-1]
        if rows.datetime.iloc[0] <= 0:
            return
        stamp = int(rows.datetime.iloc[-1])
        if state['last'].get(symbol) == stamp:
            return
        sign, change = trend_server.direction(rows, rule)
        if symbol in state['last'] and sign and state['active'].get(symbol) != sign:
            now = datetime.now(ZoneInfo('Asia/Shanghai'))
            record = {'id': f'{symbol}:{stamp}:{sign}', 'timestamp': now.timestamp(),
                      'date': now.strftime('%Y-%m-%d'), 'symbol': symbol,
                      'direction': '上涨' if sign > 0 else '下跌', 'change': change,
                      'minutes': rule['minutes'], 'price': trend_quote_price(quote)}
            with trend_history_lock:
                trend_history_path.parent.mkdir(parents=True, exist_ok=True)
                with trend_history_path.open('a', encoding='utf-8') as out:
                    out.write(json.dumps(record, ensure_ascii=False) + '\n')
                trend_live_events.appendleft(record)
            with trend_server.lock:
                trend_server.events.appendleft((now.strftime('%H:%M:%S'), symbol,
                    record['direction'], f'{change:+.2f}%'))
        state['last'][symbol], state['active'][symbol] = stamp, sign
        trend_server.status = f"已加载 {len(state['series'])} 个主力合约"
    while True:
        try:
            if not trend_server.rules.get('enabled', True):
                state.update(quotes=None, quote_task=None, series={}, last={}, active={}, rules=None)
                trend_server.status = '扫描已关闭'
                time.sleep(.25)
                continue
            workspace._live_worker.submit(step, priority=1).result()
        except Exception as exc:
            trend_server.status = f'趋势数据待恢复 · {type(exc).__name__}'
            time.sleep(3)
        time.sleep(.02)

@app.get('/api/trend/history')
def trend_history():
    requested = request.args.get('date') or datetime.now(ZoneInfo('Asia/Shanghai')).strftime('%Y-%m-%d')
    try:
        datetime.strptime(requested, '%Y-%m-%d')
    except ValueError:
        return jsonify(error='日期格式无效'), 400
    records = []
    with trend_history_lock:
        if trend_history_path.exists():
            for line in trend_history_path.read_text(encoding='utf-8').splitlines():
                try:
                    event = json.loads(line)
                    if event.get('date') == requested:
                        event['current_change'] = trend_current.get(event['symbol'], {}).get('change')
                        event['quote_time'] = trend_current.get(event['symbol'], {}).get('quote_time')
                        records.append(event)
                except (ValueError, KeyError, TypeError):
                    continue
    return jsonify(records=sorted(records, key=lambda row: row['timestamp'], reverse=True), date=requested)


@app.delete('/api/trend/events')
def clear_trend_events():
    if request.headers.get('Origin') not in (None, request.host_url.rstrip('/')):
        return jsonify(error='来源无效'), 403
    with trend_server.lock:
        trend_server.events.clear()
    return jsonify(ok=True)


@app.route('/api/trend', methods=['GET', 'POST'])
def trend():
    if request.method == 'POST':
        return trend_server.index()
    return jsonify(trend_server.state())

if __name__ == '__main__':
    threading.Thread(target=workspace.initialize_market, daemon=True).start()
    threading.Thread(target=workspace.reminder.monitor, args=(workspace._live_worker, workspace.tq), daemon=True).start()
    threading.Thread(target=scan_trends, daemon=True).start()
    app.run(host='127.0.0.1', port=5341, threaded=True, use_reloader=False)
