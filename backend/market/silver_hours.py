"""Shanghai silver trading sessions in China time, including pre-holiday nights."""
from datetime import date, timedelta

# SHFE holiday notices. Update when the next annual notice is published.
HOLIDAYS = set()
for start, end in [
    ("2026-01-01",3), ("2026-02-15",23), ("2026-04-04",6),
    ("2026-05-01",5), ("2026-06-19",21), ("2026-09-25",27), ("2026-10-01",7),
    ("2027-01-01",3), ("2027-02-05",13), ("2027-04-03",5),
    ("2027-05-01",5), ("2027-06-09",9), ("2027-09-15",15), ("2027-10-01",7),
]:
    first = date.fromisoformat(start)
    HOLIDAYS.update(first.replace(day=i) for i in range(first.day, end+1))


def business_day(day):
    return day.weekday() < 5 and day not in HOLIDAYS


def silver_session(now):
    day = now.date()
    minute = now.hour*60 + now.minute
    if minute < 150 or minute >= 20*60+55:
        start = day if minute >= 150 else day-timedelta(days=1)
        following = start+timedelta(days=3 if start.weekday()==4 else 1)
        return business_day(start) and business_day(following)
    return business_day(day) and (540 <= minute < 615 or 630 <= minute < 690
                                  or 810 <= minute < 900 or
                                  (535 <= minute < 540 and day-timedelta(
                                      days=3 if day.weekday()==0 else 1) in HOLIDAYS))
