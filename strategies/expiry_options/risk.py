

def risk(job, prices):
    entry = job["entry"]["price"]
    pct = round(100*(entry-sum(prices))/entry, 6)
    job["pct"] = pct
    job["stage"] = max(job.get("stage", 0), 2 if pct >= 30 else 1 if pct >= 10 else 0)
    if min(prices) == 0:
        return "单腿归零"
    if pct <= -50 or pct >= 80:
        return "止损" if pct < 0 else "止盈"
    if job["stage"] and pct <= (2 if job["stage"] == 1 else 0):
        return "阶段回撤"


