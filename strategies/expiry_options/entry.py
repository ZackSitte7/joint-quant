from datetime import date, timedelta
import re
from market.silver_hours import business_day

def schedule(group):
    day = date.fromisoformat(group["expiry"])
    if day.year not in (2026, 2027):
        return None
    for _ in range(3):
        day -= timedelta(days=1)
        while not business_day(day):
            day -= timedelta(days=1)
    if day.year < 2026:
        return None
    return f"{day} " + ("09:30" if group["series"].startswith("CFFEX.") else "09:00")


def product(series):
    return re.sub(r"\d+$", "", series)


def next_open(group, now):
    """Beijing morning only. The expiry date is never eligible."""
    first = schedule(group)
    if not first:
        return None
    day = max(date.fromisoformat(first[:10]), now.date())
    while day.isoformat() < group["expiry"]:
        at = str(day) + first[10:]
        if business_day(day) and at >= now.strftime("%Y-%m-%d %H:%M"):
            return at
        day += timedelta(days=1)
    return None


