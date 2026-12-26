"""Normalize a five-level quote for the Windows ladder."""
import math


def value(v):
    return v if math.isfinite(v) and abs(v) < 1e12 else 0


def snapshot(q):
    book = []
    for i in range(1, 6):
        for side in ("bid", "ask"):
            p = value(getattr(q, f"{side}_price{i}", 0))
            n = value(getattr(q, f"{side}_volume{i}", 0))
            book.extend([p, n] if p > 0 and n > 0 else [0, 0])
    return [
        str(q.datetime),
        *[
            value(getattr(q, k, 0))
            for k in (
                "last_price",
                "volume",
                "lower_limit",
                "upper_limit",
                "pre_settlement",
                "open_interest",
            )
        ],
        *book,
    ]
