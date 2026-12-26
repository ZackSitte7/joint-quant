from simnow import Trader, order_flags

assert order_flags("buy_open", "SHFE") == ("0", "0")
assert order_flags("sell_open", "DCE") == ("1", "0")
assert order_flags("sell_close", "SHFE", "today") == ("1", "3")
assert order_flags("buy_close", "INE", "previous") == ("0", "4")
assert order_flags("sell_close", "DCE", "today") == ("1", "1")
trader = Trader.__new__(Trader)
trader.online = True
trader.order_ref = 0
trader.cfg = dict(broker="9999", user="test")
trader.send = lambda *args, **kw: (args, kw)
ref, (_, field) = trader.place_limit("rb2705", "SHFE", "sell_close", 3000, 1,
                                    bucket="today", available=1, tick_size=1,
                                    settlement_confirmed=True)
assert ref == "1" and field["CombOffsetFlag"] == "3"
for qty, price, confirmed in [(2, 3000, True), (1, 3000.5, True), (1, 3000, False)]:
    try:
        trader.place_limit("rb2705", "SHFE", "sell_close", price, qty, available=1,
                           bucket="today", tick_size=1, settlement_confirmed=confirmed)
    except (ValueError, RuntimeError):
        continue
    raise AssertionError("Invalid order was accepted")
print("Offline order checks passed")
