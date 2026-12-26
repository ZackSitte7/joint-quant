from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class ChinaFuturesTick:
    trade_key: str
    source: str
    exchange: str
    instrument: str
    tick_id: int
    timestamp_ns: int
    trading_day: str
    price: float
    size: int
    cumulative_volume: int
    side: str = "unknown"
    side_source: str = "unavailable"
    volume_multiple: int = 1
    amount: float | None = None
    open_interest: int | None = None
    bid_price1: float | None = None
    bid_volume1: int | None = None
    ask_price1: float | None = None
    ask_volume1: int | None = None
    bid_price2: float | None = None
    bid_volume2: int | None = None
    ask_price2: float | None = None
    ask_volume2: int | None = None
    bid_price3: float | None = None
    bid_volume3: int | None = None
    ask_price3: float | None = None
    ask_volume3: int | None = None
    bid_price4: float | None = None
    bid_volume4: int | None = None
    ask_price4: float | None = None
    ask_volume4: int | None = None
    bid_price5: float | None = None
    bid_volume5: int | None = None
    ask_price5: float | None = None
    ask_volume5: int | None = None

    @classmethod
    def identity(
        cls, source: str, exchange: str, instrument: str, timestamp_ns: int, tick_id: int
    ) -> str:
        return ":".join(
            (
                source.strip().lower(),
                exchange.strip().upper(),
                instrument.strip(),
                str(int(timestamp_ns)),
                str(int(tick_id)),
            )
        )


@dataclass(frozen=True)
class CollectionSubscription:
    source: str
    exchange: str
    instrument: str
    state: str
    updated_at_ns: int

    @property
    def market_key(self) -> str:
        return f"{self.source.lower()}:{self.exchange.upper()}:{self.instrument}"
