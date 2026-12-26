from __future__ import annotations

import math
from datetime import datetime
from zoneinfo import ZoneInfo

from core.models import ChinaFuturesTick


BEIJING = ZoneInfo("Asia/Shanghai")


def finite(value: object) -> bool:
    try:
        return math.isfinite(float(value))
    except (TypeError, ValueError):
        return False


def optional_float(value: object) -> float | None:
    return float(value) if finite(value) else None


def optional_int(value: object) -> int | None:
    return int(value) if finite(value) else None


def infer_side(
    price: float,
    previous_price: float | None,
    previous_bid: float | None,
    previous_ask: float | None,
    previous_side: str = "unknown",
) -> tuple[str, str]:
    """Estimate aggressor side; TqSdk Tick does not provide it directly."""
    if previous_ask is not None and price >= previous_ask:
        return "buy", "quote_test"
    if previous_bid is not None and price <= previous_bid:
        return "sell", "quote_test"
    if previous_price is not None and price > previous_price:
        return "buy", "tick_test"
    if previous_price is not None and price < previous_price:
        return "sell", "tick_test"
    if previous_side in ("buy", "sell"):
        return previous_side, "tick_test_carry"
    return "unknown", "unavailable"


def normalize_transition(
    symbol: str,
    row: object,
    *,
    previous_volume: int,
    previous_price: float | None,
    previous_bid: float | None,
    previous_ask: float | None,
    previous_side: str = "unknown",
    volume_multiple: int = 1,
) -> ChinaFuturesTick | None:
    tick_id = int(getattr(row, "id"))
    timestamp_ns = int(getattr(row, "datetime"))
    cumulative_volume = int(getattr(row, "volume"))
    if cumulative_volume < previous_volume:
        return None
    size = cumulative_volume - previous_volume
    raw_price = getattr(row, "last_price")
    if size <= 0 or timestamp_ns <= 0 or not finite(raw_price):
        return None
    price = float(raw_price)
    exchange, instrument = split_symbol(symbol)
    side, side_source = infer_side(
        price, previous_price, previous_bid, previous_ask, previous_side
    )
    multiplier = max(1, int(volume_multiple or 1))
    fields: dict[str, object] = {}
    for level in range(1, 6):
        fields[f"bid_price{level}"] = optional_float(getattr(row, f"bid_price{level}", None))
        fields[f"bid_volume{level}"] = optional_int(getattr(row, f"bid_volume{level}", None))
        fields[f"ask_price{level}"] = optional_float(getattr(row, f"ask_price{level}", None))
        fields[f"ask_volume{level}"] = optional_int(getattr(row, f"ask_volume{level}", None))
    natural_day = datetime.fromtimestamp(timestamp_ns / 1_000_000_000, BEIJING).strftime("%Y%m%d")
    return ChinaFuturesTick(
        trade_key=ChinaFuturesTick.identity(
            "tqsdk", exchange, instrument, timestamp_ns, tick_id
        ),
        source="tqsdk",
        exchange=exchange,
        instrument=instrument,
        tick_id=tick_id,
        timestamp_ns=timestamp_ns,
        trading_day=natural_day,
        price=price,
        size=size,
        cumulative_volume=cumulative_volume,
        side=side,
        side_source=side_source,
        volume_multiple=multiplier,
        amount=price * size * multiplier,
        open_interest=optional_int(getattr(row, "open_interest", None)),
        **fields,
    )


def split_symbol(symbol: str) -> tuple[str, str]:
    value = symbol.strip()
    if "." not in value:
        raise ValueError("symbol must include exchange, for example SHFE.fu2705")
    exchange, instrument = value.split(".", 1)
    if not exchange or not instrument:
        raise ValueError("invalid China Futures symbol")
    return exchange.upper(), instrument
