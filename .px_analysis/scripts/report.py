import pickle, html, statistics as st
from datetime import datetime, timezone, timedelta
from pathlib import Path
import pandas as pd

ROOT = Path('/workspace/.px_analysis')
TZ = timezone(timedelta(hours=8))


def fmt(x, n=2, dash='—'):
    if x is None: return dash
    try:
        return f"{x:.{n}f}"
    except Exception:
        return str(x)


def pct_color(v):
    if v is None: return '#888'
    if v >= 50: return '#16a34a'
    if v >= 0: return '#65a30d'
    if v >= -20: return '#d97706'
    return '#dc2626'


def main():
    rows = pickle.load(open(ROOT / 'results.pkl', 'rb'))
    deep = {r['series']: r for r in pickle.load(open(ROOT / 'deep.pkl', 'rb'))}
    ok = [r for r in rows if r.get('status') == 'ok']
    ok.sort(key=lambda r: r['expiry'])
    closed = [r for r in ok if r.get('expiry_pct') is not None]
    open_pos = [r for r in ok if r.get('expiry_pct') is None]
    deep_ok = [deep[r['series']] for r in closed if r['series'] in deep]

    # ---- stats ----
    def stats_of(vals):
        vals = [v for v in vals if v is not None]
        if not vals: return dict(n=0, mean=None, median=None, win=None, total=None)
        return dict(n=len(vals), mean=round(st.mean(vals), 2), median=round(st.median(vals), 2),
                    win=round(100 * sum(1 for v in vals if v > 0) / len(vals), 1),
                    total=round(sum(vals), 1))

    from collections import Counter
    reasons = Counter(r.get('trigger') for r in closed)
    strat = stats_of([r.get('realized_pct_next') for r in closed])
    hold = stats_of([r.get('expiry_pct') for r in closed])
    rule_pct = stats_of([r.get('trigger_pct') for r in closed])
    # cumulative points (realistic next-bar fill)
    cum_strat, cum_hold = [], []
    s = h = 0.0
    for r in closed:
        sp = r.get('realized_points_next')
        if sp is None and r.get('expiry_value') is not None:
            sp = r['entry_sum'] - sum(r['expiry_value'])
        hp = r['entry_sum'] - sum(r.get('expiry_value') or r['last_px'])
        s += sp or 0; h += hp or 0
        cum_strat.append(round(s, 1)); cum_hold.append(round(h, 1))
    mult = ok[0]['mult'] if ok else 5

    # floor / zero facts
    floor_rows = [d for d in deep_ok if d.get('first_floor')]
    zero_triggers = [r for r in closed if r.get('trigger') == '单腿归零']
    min_px_all = min(min(d.get('min_px', [9e9, 9e9])) for d in deep_ok)
    # counterfactual: trigger at 0.5
    cf05 = [d['cf_floor'].get('realized_pct') for d in deep_ok]
    cf_stats = stats_of(cf05)
    # stage2 reached then exited <= 0
    stage2_back = [r for r in closed if r.get('stage') == 2 and (r.get('trigger_pct') or 0) <= 0]
    rule_exits = [r for r in closed if r.get('trigger') != '到期未触发']
    worst_rule = min([r.get('realized_pct_next') or 0 for r in rule_exits]) if rule_exits else None
    worst_hold = min([r.get('expiry_pct') or 0 for r in closed]) if closed else None
    floor_stage2 = [d for d in floor_rows if (d['first_floor']['pct'] or 0) >= 30]
    expired_no_trigger = [r for r in closed if r.get('trigger') == '到期未触发']

    # ---- charts ----
    W = 900
    # chart 1: per-cycle realized pct bars
    n = len(closed)
    bw = W / max(n, 1)
    maxv = max(80, max(abs(r.get('realized_pct_next') or 0) for r in closed))
    H = 260
    zero_y = 30 + H * maxv / (2 * maxv)  # centered
    bars = []
    for i, r in enumerate(closed):
        v = r.get('realized_pct_next') or 0
        h = abs(v) / (2 * maxv) * H
        x = i * bw + bw * 0.12
        y = zero_y - h if v >= 0 else zero_y
        color = pct_color(v)
        bars.append(f'<rect x="{x:.1f}" y="{y:.1f}" width="{bw*0.76:.1f}" height="{h:.1f}" fill="{color}" rx="2"><title>{r["series"]} {fmt(v)}% {r.get("trigger")}</title></rect>')
        bars.append(f'<text x="{i*bw+bw/2:.1f}" y="{H+48}" font-size="9" text-anchor="end" transform="rotate(-50 {i*bw+bw/2:.1f} {H+48})" fill="#555">{r["series"]}</text>')
    chart1 = f'<svg viewBox="0 0 {W} {H+60}" width="100%" style="max-width:{W}px">' \
             f'<line x1="0" y1="{zero_y}" x2="{W}" y2="{zero_y}" stroke="#94a3b8"/>' \
             + ''.join(bars) + '</svg>'

    # chart 2: cumulative points strategy vs hold
    pts_s = [(i, v) for i, v in enumerate(cum_strat)]
    pts_h = [(i, v) for i, v in enumerate(cum_hold)]
    lo = min(min(cum_strat), min(cum_hold), 0) - 10
    hi = max(max(cum_strat), max(cum_hold), 0) + 10
    def line(pts, color):
        out = []
        for i, v in pts:
            x = 40 + i * (W - 60) / max(n - 1, 1)
            y = 20 + (hi - v) / (hi - lo) * 180
            out.append(f"{x:.1f},{y:.1f}")
        return f'<polyline points="{" ".join(out)}" fill="none" stroke="{color}" stroke-width="2"/>'
    def ytick(v):
        y = 20 + (hi - v) / (hi - lo) * 180
        return f'<line x1="36" y1="{y:.1f}" x2="{W-20}" y2="{y:.1f}" stroke="#e2e8f0"/>' \
               f'<text x="32" y="{y+3:.1f}" font-size="10" text-anchor="end" fill="#64748b">{v:.0f}</text>'
    chart2 = f'<svg viewBox="0 0 {W} 220" width="100%" style="max-width:{W}px">' + ''.join(ytick(v) for v in (lo, (lo+hi)/2, hi)) + line(pts_s, '#2563eb') + line(pts_h, '#94a3b8') + \
             f'<text x="{W-140}" y="14" font-size="11" fill="#2563eb">策略（规则平仓）</text><text x="{W-140}" y="28" font-size="11" fill="#64748b">持有到期</text></svg>'

    # ---- table rows ----
    def row_html(r):
        d = deep.get(r['series'], {})
        ff = d.get('first_floor')
        floor_txt = f"{ff['dt'][5:16]} {ff['leg']}腿 0.5 (pct {ff['pct']}%)" if ff else '—'
        trig = r.get('trigger')
        if r.get('expiry_pct') is None:
            trig_txt = f"持仓中（截至 {r.get('last_dt','')[5:16]}）"
        else:
            trig_txt = f"{trig} {r.get('trigger_dt','')[5:16]} @ {fmt(r.get('trigger_pct'))}%"
        call_txt = f"{int(r['call_strike'])} / {fmt(r['call_px'],1)}"
        put_txt = f"{int(r['put_strike'])} / {fmt(r['put_px'],1)}"
        spike = ' ⚠异常价' if r.get('spike') else ''
        return (f"<tr><td><b>{r['series']}</b></td><td>{r['expiry']}</td><td>{r['entry_date']}</td>"
                f"<td>{fmt(r['S'],1)}</td><td>{call_txt}</td><td>{put_txt}</td><td>{fmt(r['entry_sum'],1)}</td>"
                f"<td>{html.escape(trig_txt)}{spike}</td><td>{fmt(r.get('realized_pct_next'))}%</td>"
                f"<td>{fmt(r.get('expiry_pct'))}%</td><td>{floor_txt}</td></tr>")

    table = '\n'.join(row_html(r) for r in ok)

    # floor table
    floor_table = ''
    for d in floor_rows:
        ff = d['first_floor']; tr = d.get('trigger')
        floor_table += (f"<tr><td><b>{d['series']}</b></td><td>{d['expiry']}</td><td>{ff['dt']}</td>"
                        f"<td>{'看涨' if ff['leg']=='call' else '看跌'}腿</td><td>{fmt(ff['other'],1)}</td>"
                        f"<td>{ff['pct']}%</td><td>{tr['reason'] if tr else '—'} @ {fmt(tr['pct'] if tr else None)}%</td>"
                        f"<td>{fmt(d.get('expiry_pct'))}%</td>"
                        f"<td>{d['cf_floor'].get('trigger')} @ {fmt(d['cf_floor'].get('trigger_pct'))}% → {fmt(d['cf_floor'].get('realized_pct'))}%</td></tr>")

    reason_cards = ''.join(f'<div class="chip"><b>{k}</b><span>{v}</span></div>' for k, v in reasons.most_common())

    html_doc = f"""<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>PX 期权双卖策略历史回测与归零分析</title>
<style>
body{{font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;margin:0;background:#f8fafc;color:#0f172a}}
main{{max-width:1080px;margin:0 auto;padding:28px 20px 60px}}
h1{{font-size:24px;margin:0 0 6px}} h2{{font-size:18px;margin:34px 0 10px;border-left:4px solid #2563eb;padding-left:8px}}
.sub{{color:#64748b;font-size:13px}}
.cards{{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;margin:18px 0}}
.card{{background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:12px 14px}}
.card b{{display:block;font-size:22px;color:#0f172a}} .card span{{font-size:12px;color:#64748b}}
.chip{{display:inline-flex;gap:6px;align-items:center;background:#fff;border:1px solid #e2e8f0;border-radius:999px;padding:4px 12px;margin:3px 4px 3px 0;font-size:13px}}
.chip span{{color:#2563eb;font-weight:600}}
table{{border-collapse:collapse;width:100%;font-size:12.5px;background:#fff}}
th,td{{border:1px solid #e2e8f0;padding:5px 7px;text-align:center;white-space:nowrap}}
th{{background:#f1f5f9;position:sticky;top:0}} .wrap{{overflow-x:auto;border-radius:8px;border:1px solid #e2e8f0}}
.note{{background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:12px 16px;font-size:13px;line-height:1.7}}
ul{{font-size:13.5px;line-height:1.8}} code{{background:#eef2ff;padding:1px 5px;border-radius:4px}}
.grid2{{display:grid;grid-template-columns:1fr 1fr;gap:14px}} @media(max-width:820px){{.grid2{{grid-template-columns:1fr}}}}
</style></head><body><main>
<h1>PX 期权“双卖”策略历史回测与“归零”情形分析</h1>
<div class="sub">标的：郑商所对二甲苯（CZCE.PX）期权 · 周期：PX405–PX702（{ok[0]['expiry']} 至 {ok[-1]['expiry']}） · 数据：天勤 TqSdk 1 分钟 K 线 · 生成时间：{datetime.now(TZ).strftime('%Y-%m-%d %H:%M')}（北京时间）</div>

<div class="cards">
<div class="card"><span>回测周期（成功开仓 / 已到期）</span><b>{len(ok)} / {len(closed)}</b></div>
<div class="card"><span>策略 实盘估算平均收益</span><b style="color:{pct_color(strat['mean'])}">{fmt(strat['mean'])}%</b></div>
<div class="card"><span>策略 胜率</span><b>{fmt(strat['win'],1)}%</b></div>
<div class="card"><span>策略 累计（点数 / 元每组）</span><b>{fmt(strat['total'],1)} / {fmt((strat['total'] or 0)*mult,0)}</b></div>
<div class="card"><span>持有到期 平均 / 胜率</span><b style="color:{pct_color(hold['mean'])}">{fmt(hold['mean'])}% / {fmt(hold['win'],1)}%</b></div>
<div class="card"><span>“单腿归零”(=0) 触发</span><b style="color:#dc2626">{len(zero_triggers)}</b></div>
</div>

<h2>一、结论摘要</h2>
<div class="note">
<ol>
<li><b>“单腿归零”规则在 PX 期权上实际不会触发。</b>PX 期权最小变动价位 0.5 元/吨，全部历史 1 分钟数据中卖腿最低价 = {min_px_all}，从未出现 0；代码里 <code>min(prices) == 0</code> 的“单腿归零”条件 {len(zero_triggers)} 次命中。实盘报价的 <code>last_price</code> 同样以 0.5 为底，或在无成交时为 NaN（<code>valid_last</code> 直接跳过），所以“归零”在系统里表现为<b>价格触底 0.5</b>。</li>
<li><b>实际退出以“阶段回撤”为主：</b>{reason_cards}。触底 0.5 的周期共 {len(floor_rows)} 个，其中 {len(floor_stage2)} 个触底时 pct 已达 stage 2（≥30%）；但规则不会因触底而平仓，而是继续持有等待另一腿回落/反弹，最终结果分化明显（见第五节）。另有 {len(expired_no_trigger)} 个周期全程未触发任何规则：PX412 的卖出看跌腿 4 天零成交、<code>last</code> 停在 71 不再更新，风控“看不见”亏损，最终持有到期被行权，按标的到期价计亏损 {fmt(next((r.get('expiry_pct') for r in closed if r['series']=='PX412'), None))}%。</li>
<li><b>策略 vs 持有到期：</b>按实盘估算（开仓价=09:00 收盘−0.5/腿，平仓价=触发后下一根有成交 K 线收盘+0.5/腿），策略平均 {fmt(strat['mean'])}%（中位 {fmt(strat['median'])}%，胜率 {fmt(strat['win'],1)}%），持有到期平均 {fmt(hold['mean'])}%（胜率 {fmt(hold['win'],1)}%）；规则平仓显著降低了尾部亏损（触发退出最差 {fmt(worst_rule)}%，持有到期最差 {fmt(worst_hold)}%），但“阶段回撤”也多次把 ≥30% 的浮盈回吐到 ≤0 才离场。</li>
<li><b>反事实：</b>若把“单腿归零”改为“任一腿价格 ≤0.5 即平仓”，平均收益变为 {fmt(cf_stats['mean'])}%（胜率 {fmt(cf_stats['win'],1)}%），与现行规则相比{ '更高' if (cf_stats['mean'] or 0) > (strat['mean'] or 0) else '更低' }（现行 {fmt(strat['mean'])}%）。</li>
</ol>
</div>

<h2>二、策略规则（复刻自仓库代码）</h2>
<div class="note">
<ul>
<li><b>开仓时间</b>：到期日前第 3 个交易日 09:00（郑商所 09:00，中金所 09:30）；到期日不开新仓。<code>strategies/expiry_options/entry.py</code></li>
<li><b>选腿</b>：标的价 S = 期货最新价；看涨选 <code>行权价 &gt; S</code>、看跌选 <code>行权价 &lt; S</code>，权利金 <code>10 &lt; price &lt; 100</code>，各取<b>权利金最大（最接近 100）</b>的一档；两腿都存在才开仓。<code>selection.py</code></li>
<li><b>成交</b>：两腿各卖开 1 手，限价=买一价（实盘）；回测用 09:00 分钟收盘 − 0.5 近似买一价。</li>
<li><b>风控</b>（<code>risk.py</code>，<code>pct = 100×(入场权利金−当前价之和)/入场权利金</code>）：
 ① <code>min(prices) == 0</code> → 单腿归零；② <code>pct ≥ 80%</code> → 止盈；③ <code>pct ≤ −50%</code> → 止损；
 ④ 阶段回撤：<code>pct</code> 曾 ≥10% 记为 stage 1，回落到 ≤2% 平仓；曾 ≥30% 记为 stage 2，回落到 ≤0% 平仓（stage 只升不降）。
 平仓=两腿买平，限价=卖一价（实盘）；回测用触发后一根 1 分钟收盘 + 0.5 近似卖一价。</li>
<li><b>到期</b>：未触发任何条件的持仓持有至到期，按标的到期日收盘价计内在价值（<code>expiry_pct</code>）。</li>
</ul>
</div>

<h2>三、数据与方法</h2>
<div class="note">
<ul>
<li>数据源：天勤 TqSdk（项目部署包内的天勤账号），<code>get_kline_serial</code> 1 分钟 K 线（含夜盘），覆盖 PX405–PX702 共 {len(ok)} 个周期（PX702 持仓中，其余 {len(closed)} 个已到期）；到期日历取标的期货日线交易日，PX702 按项目 <code>business_day</code> 规则计算。</li>
<li>标的价 S：优先取期货 1 分钟 09:00 收盘；早期合约期货 1 分钟数据不覆盖开仓日时，用同一时刻近 ATM 看涨/看跌期权平价 <code>F = K + C − P</code> 估算（误差约 0.1–0.3%）。</li>
<li>开仓腿选择与实盘一致：09:00 分钟收盘价（=该分钟最后成交价）代入 <code>choose()</code> 规则。实盘预览还要求报价 8 秒内新鲜；历史数据无法复现盘口刷新，故仅用成交价近似。</li>
<li>平仓触发用分钟收盘（≈实盘 <code>last</code>）；实盘成交价用卖一价，回测取<b>触发后下一根有成交且价格正常的 K 线收盘 + 0.5/腿</b>（规避如 PX408 的 1 手异常成交价 621.5 造成的假触发/假亏损）。表中同时给出规则口径 <code>trigger_pct</code>。</li>
<li>局限：样本仅 {len(closed)} 个已到期周期；1 分钟粒度无法还原盘口买卖一价与盘中瞬时触发顺序；未计手续费；到期日流动性与行权结算做了简化（如 PX412 的 0 成交腿无法确定实盘能否成交）。</li>
</ul>
</div>

<h2>四、逐周期回测结果</h2>
<div class="wrap"><table>
<thead><tr><th>系列</th><th>到期日</th><th>开仓日</th><th>标的 S</th><th>卖开 C（行权/价格）</th><th>卖开 P（行权/价格）</th><th>权利金合计</th><th>触发（时间 @ pct）</th><th>实盘估算收益</th><th>持有到期</th><th>卖腿触底 0.5</th></tr></thead>
<tbody>
{table}
</tbody></table></div>

<h2>五、“归零”专题</h2>
<div class="note">
<b>事实核查：</b>全部样本 1 分钟 K 线中，卖出腿最低收盘价 = {min_px_all}（=最小变动价位 0.5），出现 0 的 K 线 0 根；“单腿归零”(<code>min(prices)==0</code>) 触发 0 次。若按“价格触底 0.5”理解“归零”，共有 {len(floor_rows)} 个周期在持仓期间发生过。
</div>
<br>
<div class="wrap"><table>
<thead><tr><th>系列</th><th>到期日</th><th>首次触底时间</th><th>触底腿</th><th>另一腿当时价格</th><th>触底时 pct</th><th>策略实际退出</th><th>持有到期</th><th>反事实：≤0.5 即平仓</th></tr></thead>
<tbody>{floor_table or '<tr><td colspan="9">无</td></tr>'}</tbody></table></div>

<h2>六、图表</h2>
<div class="note" style="padding:10px 16px">
<div style="font-size:13px;color:#475569;margin-bottom:4px">各周期“实盘估算收益”（绿=止盈/正收益，橙/红=亏损；悬停看详情）</div>
{chart1}
<div style="font-size:13px;color:#475569;margin:16px 0 4px">累计盈亏（点，每组=卖开 C+P 各 1 手；×{mult:.0f}=元）：蓝=策略规则平仓，灰=持有到期</div>
{chart2}
</div>

<h2>七、结论与建议</h2>
<div class="note">
<ul>
<li><b>归零规则形同虚设：</b>PX 期权价格底为 0.5，<code>min==0</code> 不可能触发；历史上 0 次。若希望“一腿归零就止盈落袋”，应把阈值改为 <code>min(prices) &lt;= 0.5</code>（或 ≤1.0）。回测反事实显示改为 ≤0.5 后平均收益 {fmt(cf_stats['mean'])}% vs 现行 {fmt(strat['mean'])}%，差异来自 {len(floor_rows)} 个触底周期（如 PX405 触底后另一腿先涨后跌，提前平仓会少赚；PX406 触底后回吐到亏损，提前平仓更好）。</li>
<li><b>阶段回撤是主要退出方式（{reasons.get('阶段回撤',0)}/{len(closed)}），且回吐严重：</b>{len(stage2_back)} 个周期曾达到 stage 2（≥30%）却最终在 pct≤0 才平仓，平均实盘估算 {fmt(stats_of([r.get('realized_pct_next') for r in stage2_back])['mean'])}%。可考虑把 stage 2 的保底阈值从 0% 提高到 5–10%，或把止盈阈值从 80% 降到 50–60% 以锁定利润。</li>
<li><b>异常 last 价风险：</b>PX408 中出现 1 手成交把 last 打到 621.5（正常 ~40），策略按 <code>last</code> 判定立即“止损”（规则 pct -367%），但此时按卖一价成交其实是<b>盈利平仓</b>（约 +{fmt(next((r.get('realized_pct_next') for r in ok if r['series']=='PX408'), None))}%）——一次误判把本可止盈/持有的仓位提前平掉。建议风控判断用盘口中间价或剔除异常价，避免假触发。</li>
<li><b>风控盲区：</b>PX412 的看跌腿连续 4 个交易日 0 成交、<code>last</code> 停在 71，而到期内在价值 300；依赖 <code>last</code> 的风控全程未触发（<code>valid_last</code> 只校验是否有限值，不校验新鲜度），最终持有到期被行权亏损 {fmt(next((r.get('expiry_pct') for r in closed if r['series']=='PX412'), None))}%。建议对临近到期持仓增加“按标的价重估 + 到期前强制平仓/移仓”的兜底。</li>
<li><b>策略 vs 持有到期：</b>持有到期尾部风险大（最差 {fmt(worst_hold)}%，PX508 持有到期被行权），规则触发平仓最差 {fmt(worst_rule)}%；但阶段回撤在震荡行情里频繁“先赚后亏”，本样本持有到期平均 {fmt(hold['mean'])}%/胜率 {fmt(hold['win'],1)}% 高于策略的 {fmt(strat['mean'])}%/{fmt(strat['win'],1)}%。</li>
</ul>
</div>

</main></body></html>"""
    out = Path('/workspace/docs/px_double_sell_analysis.html')
    out.write_text(html_doc, encoding='utf8')
    print("written", out, len(html_doc))
    # also csv
    df = pd.DataFrame([{
        'series': r['series'], 'expiry': r['expiry'], 'entry_date': r['entry_date'], 'S': r['S'],
        'call': r['call'], 'call_strike': r['call_strike'], 'call_px': r['call_px'],
        'put': r['put'], 'put_strike': r['put_strike'], 'put_px': r['put_px'],
        'entry_sum': r['entry_sum'], 'trigger': r.get('trigger'), 'trigger_dt': r.get('trigger_dt'),
        'trigger_pct': r.get('trigger_pct'), 'stage': r.get('stage'), 'spike': r.get('spike'),
        'realized_pct_next': r.get('realized_pct_next'), 'realized_points_next': r.get('realized_points_next'),
        'expiry_pct': r.get('expiry_pct'), 'S_expiry': r.get('S_expiry'),
        'legs_expired_worthless': r.get('legs_expired_worthless'),
        'first_floor_dt': (deep.get(r['series'], {}).get('first_floor') or {}).get('dt'),
        'first_floor_leg': (deep.get(r['series'], {}).get('first_floor') or {}).get('leg'),
        'first_floor_pct': (deep.get(r['series'], {}).get('first_floor') or {}).get('pct'),
        'min_px_call': (deep.get(r['series'], {}).get('min_px') or [None])[0],
        'min_px_put': (deep.get(r['series'], {}).get('min_px') or [None, None])[1],
        'cf_floor_trigger': (deep.get(r['series'], {}).get('cf_floor') or {}).get('trigger'),
        'cf_floor_pct': (deep.get(r['series'], {}).get('cf_floor') or {}).get('trigger_pct'),
        'cf_floor_realized': (deep.get(r['series'], {}).get('cf_floor') or {}).get('realized_pct'),
    } for r in ok])
    csv = Path('/workspace/docs/px_double_sell_trades.csv')
    df.to_csv(csv, index=False, encoding='utf-8-sig')
    print("written", csv)


if __name__ == '__main__':
    main()
