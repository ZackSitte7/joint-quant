"""CTP Trader connection and read-only SimNow probe for Windows."""
import argparse
import getpass
import json
from pathlib import Path
from queue import Empty, Queue
from time import monotonic, sleep

from openctp_ctp import tdapi as td

LOCAL = Path(__file__).resolve().parent.parent / "backend" / ".local"
FRONT_HOSTS = {"182.254.243.31", "182.254.243.32", "180.168.146.187", "180.168.146.188", "218.202.237.33", "58.246.132.176"}


def order_flags(action, exchange, bucket=None):
    if action not in {"buy_open", "sell_open", "sell_close", "buy_close"}:
        raise ValueError("Unknown order action")
    direction = "0" if action.startswith("buy") else "1"
    if action.endswith("open"):
        return direction, "0"
    if bucket == "combined" and exchange not in {"SHFE", "INE"}:
        return direction, "1"
    if bucket not in {"today", "previous"}:
        raise ValueError("Select the available position bucket before closing")
    return direction, {"today": "3", "previous": "4"}[bucket] if exchange in {"SHFE", "INE"} else "1"


class Trader(td.CThostFtdcTraderSpi):
    def __init__(self, cfg):
        super().__init__()
        self.cfg = cfg
        self.events = Queue()
        self.order_events = Queue()
        self.request_id = 0
        self.online = False
        self.order_ref = 0
        flow = LOCAL / "flow"
        flow.mkdir(parents=True, exist_ok=True)
        front = cfg["front"]
        host, _, port = front.removeprefix("tcp://").rpartition(":")
        if not front.startswith("tcp://") or host not in FRONT_HOSTS or not port.isdecimal():
            raise ValueError("Expected a configured SimNow TCP front")
        self.api = td.CThostFtdcTraderApi.CreateFtdcTraderApi(str(flow) + "/", cfg.get("production_protocol", True))
        self.api.RegisterSpi(self)
        self.api.RegisterFront(front)
        self.api.SubscribePrivateTopic(td.THOST_TERT_QUICK)
        self.api.SubscribePublicTopic(td.THOST_TERT_QUICK)
        self.api.Init()

    def send(self, name, field, **values):
        req = getattr(td, "CThostFtdc" + field + "Field")()
        for key, value in values.items():
            setattr(req, key, value)
        self.request_id += 1
        request_id = self.request_id
        rc = getattr(self.api, "Req" + name)(req, request_id)
        if rc:
            raise RuntimeError(f"{name} rejected locally ({rc})")
        return request_id

    def OnFrontConnected(self):
        self.events.put(("front", 0, None, 0, True))

    def OnFrontDisconnected(self, reason):
        self.online = False
        self.events.put(("disconnect", 0, None, reason, True))

    def receive(self, kind, value, info, request_id, last):
        self.events.put((kind, request_id, value, info.ErrorID if info else 0, last))

    def OnRspAuthenticate(self, value, info, request_id, last):
        self.receive("auth", bool(value), info, request_id, last)

    def OnRspUserLogin(self, value, info, request_id, last):
        self.receive("login", (value.MaxOrderRef, value.FrontID, value.SessionID) if value else None, info, request_id, last)

    def OnRspError(self, info, request_id, last):
        self.receive("error", None, info, request_id, last)

    def OnRspQryTradingAccount(self, value, info, request_id, last):
        self.receive("funds", dict(balance=value.Balance, available=value.Available, margin=value.CurrMargin, frozen_margin=value.FrozenMargin, frozen_commission=value.FrozenCommission, profit=value.PositionProfit) if value else None, info, request_id, last)

    def OnRspQryInvestorPosition(self, value, info, request_id, last):
        self.receive("positions", dict(symbol=value.InstrumentID, exchange=value.ExchangeID, direction=value.PosiDirection, hedge=value.HedgeFlag, position=value.Position, today=value.TodayPosition, frozen=value.LongFrozen + value.ShortFrozen, bucket=value.PositionDate) if value else None, info, request_id, last)

    def OnRspQryOrder(self, value, info, request_id, last):
        self.receive("orders", bool(value), info, request_id, last)

    def OnRspQryTrade(self, value, info, request_id, last):
        self.receive("trades", bool(value), info, request_id, last)

    def OnRspSettlementInfoConfirm(self, value, info, request_id, last):
        self.receive("settlement", bool(value), info, request_id, last)

    def OnRtnOrder(self, value):
        if value:
            self.order_events.put(("order", value.OrderRef, value.OrderStatus,
                                   value.VolumeTraded, value.VolumeTotal, value.OrderSysID))

    def OnRtnTrade(self, value):
        if value:
            self.order_events.put(("trade", value.OrderRef, value.TradeID, value.Price, value.Volume, value.TradeDate, value.TradeTime))

    def OnRspOrderInsert(self, value, info, request_id, last):
        if info and info.ErrorID:
            self.order_events.put(("rejected", value.OrderRef if value else "", info.ErrorID))

    def OnErrRtnOrderInsert(self, value, info):
        if info and info.ErrorID:
            self.order_events.put(("rejected", value.OrderRef if value else "", info.ErrorID))

    def wait(self, kind, request_id=0, timeout=12):
        deadline = monotonic() + timeout
        rows = []
        while monotonic() < deadline:
            try:
                event, number, value, error, last = self.events.get(timeout=max(0, deadline - monotonic()))
            except Empty:
                break
            if event == "disconnect":
                raise RuntimeError(f"CTP disconnected ({error})")
            if number != request_id or event not in {kind, "error"}:
                continue
            if error:
                raise RuntimeError(f"CTP {kind} failed ({error})")
            if value:
                rows.append(value)
            if last:
                return rows
        raise TimeoutError(f"Timed out waiting for CTP {kind}")

    def login(self, password):
        self.wait("front")
        print("CTP front connected", flush=True)
        broker, user = self.cfg["broker"], self.cfg["user"]
        request = self.send("Authenticate", "ReqAuthenticate", BrokerID=broker, UserID=user,
                            AppID=self.cfg["app_id"], AuthCode=self.cfg["auth_code"])
        self.wait("auth", request)
        request = self.send("UserLogin", "ReqUserLogin", BrokerID=broker, UserID=user, Password=password)
        login = self.wait("login", request)[0]
        self.order_ref = int(login[0].strip() or 0)
        self.online = True

    def query(self, label, ctp_name):
        request = self.send("Qry" + ctp_name, "Qry" + ctp_name,
                            BrokerID=self.cfg["broker"], InvestorID=self.cfg["user"])
        return self.wait(label, request)

    def confirm_settlement(self):
        if not self.online:
            raise RuntimeError("Log in before confirming settlement")
        request = self.send("SettlementInfoConfirm", "SettlementInfoConfirm",
                            BrokerID=self.cfg["broker"], InvestorID=self.cfg["user"])
        self.wait("settlement", request)

    def place_limit(self, instrument, exchange, action, price, quantity, *,
                    available=0, bucket=None, tick_size, settlement_confirmed=False):
        """Submit one limit order after the caller reconciles position and quote."""
        from decimal import Decimal
        direction, offset = order_flags(action, exchange, bucket)
        if not self.online or not settlement_confirmed:
            raise RuntimeError("Login and confirm simulation settlement before ordering")
        if type(quantity) is not int or quantity <= 0:
            raise ValueError("Quantity must be a positive integer")
        if action.endswith("close") and quantity > available:
            raise ValueError("Insufficient available position in selected bucket")
        px, tick = Decimal(str(price)), Decimal(str(tick_size))
        if not px.is_finite() or not tick.is_finite() or px <= 0 or tick <= 0 or px % tick:
            raise ValueError("Price must be positive and aligned to tick size")
        self.order_ref += 1
        ref = str(self.order_ref)
        request = self.send("OrderInsert", "InputOrder", BrokerID=self.cfg["broker"],
                            InvestorID=self.cfg["user"], UserID=self.cfg["user"],
                            InstrumentID=instrument, ExchangeID=exchange, OrderRef=ref,
                            Direction=direction, CombOffsetFlag=offset, CombHedgeFlag="1",
                            OrderPriceType="2", TimeCondition="3", VolumeCondition="1",
                            ContingentCondition="1", ForceCloseReason="0", MinVolume=1,
                            LimitPrice=float(px), VolumeTotalOriginal=quantity)
        return ref, request

    def place_strategy_market(self, instrument, exchange, action, bucket=None):
        if not self.online:
            raise RuntimeError("CTP is offline")
        direction, offset = order_flags(action, exchange, bucket)
        self.order_ref += 1
        ref = str(self.order_ref)
        request = self.send("OrderInsert", "InputOrder", BrokerID=self.cfg["broker"],
                            InvestorID=self.cfg["user"], UserID=self.cfg["user"],
                            InstrumentID=instrument, ExchangeID=exchange, OrderRef=ref,
                            Direction=direction, CombOffsetFlag=offset, CombHedgeFlag="1",
                            OrderPriceType="1", TimeCondition="1", VolumeCondition="1",
                            ContingentCondition="1", ForceCloseReason="0", MinVolume=1,
                            VolumeTotalOriginal=1)
        return ref, request

    def close(self):
        self.api.Release()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--front")
    parser.add_argument("--user")
    args = parser.parse_args()
    config = {"broker": "9999", "app_id": "simnow_client_test", "auth_code": "0000000000000000"}
    path = LOCAL / "simnow.json"
    if path.is_file():
        config.update(json.loads(path.read_text(encoding="utf-8-sig")))
    config["front"] = args.front or config.get("front") or input("SimNow front (tcp://host:port): ").strip()
    config["user"] = args.user or config.get("user") or input("SimNow account: ").strip()
    password = config.pop("password", None) or getpass.getpass("SimNow password: ")
    trader = Trader(config)
    try:
        trader.login(password)
        print("SimNow login OK")
        for label, request in [("funds", "TradingAccount"), ("positions", "InvestorPosition"),
                               ("orders", "Order"), ("trades", "Trade")]:
            sleep(1.1)
            print(f"{label}: query OK ({len(trader.query(label, request))} rows)")
    finally:
        trader.close()


if __name__ == "__main__":
    main()
