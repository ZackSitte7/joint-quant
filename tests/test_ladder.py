"""Offline checks. Never instantiate the native bridge."""
from queue import Queue
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import ladder as l

REAL_QUERY = l.query



class MultiProductTest(unittest.TestCase):
    def test_subscribe_only_listed(self):
        with patch.object(l,"listed_codes",{"DCE.i2705"}), patch.dict(l.instruments), patch.dict(l.order_locks), patch.dict(l.watch_times):
            client=l.app.test_client()
            payload=["DCE.i2705","SHFE.i2705"]
            self.assertEqual(client.post("/api/watch",json=payload).status_code,403)
            response=client.post("/api/watch",base_url=l.ORIGIN,headers={"Origin":l.ORIGIN},json=payload)
            self.assertEqual(response.json,{"missing":["SHFE.i2705"]})
            self.assertEqual(l.instruments["i2705"],"DCE")
            self.assertIn("i2705",l.order_locks)

    def test_tick_sizes(self):
        with patch.dict(l.books,{"i2705":{"tick":.5},"au2702":{"tick":.02}}):
            self.assertTrue(l.valid_tick("i2705",800.5))
            self.assertFalse(l.valid_tick("i2705",800.25))
            self.assertTrue(l.valid_tick("au2702",1000.02))
            self.assertFalse(l.valid_tick("au2702",1000.03))

    def test_combined_close(self):
        from simnow import order_flags
        rows=[dict(exchange="DCE",direction="2",position=2,frozen=1,hedge="1")]
        action,bucket=l.action_for("sell","auto",1,rows)
        self.assertEqual(order_flags(action,"DCE",bucket),("1","1"))
        with self.assertRaises(ValueError):
            l.action_for("sell","auto",2,rows)
        with self.assertRaises(ValueError):
            order_flags(action,"SHFE",bucket)


class PositionsTest(unittest.TestCase):
    def setUp(self):
        self.rows = []
        self.calls = 0
        def query(*args, **kwargs):
            self.calls += 1
            return self.rows
        fake = SimpleNamespace(order_events=Queue(), online=True)
        override = patch.multiple(l, trader=fake, query=query, account={}, journal={},
                                  position_snapshot=None, position_version=0,
                                  refresh_positions=l.Event())
        override.start()
        self.addCleanup(override.stop)

    def test_reuse_until_event(self):
        l.read_positions()
        for _ in range(100):
            self.assertEqual(l.read_positions()[0], [])
        self.assertEqual(self.calls, 1)
        l.trader.order_events.put(("trade", "external", 0))
        self.rows = [dict(position=1, frozen=0, hedge="1", direction="2", bucket="1")]
        rows, _ = l.read_positions()
        self.assertEqual(self.calls, 2)
        self.assertEqual(l.action_for("sell", "auto", 1, rows), ("sell_close", "today"))
        self.assertRaises(ValueError, l.action_for, "sell", "close", 2, rows)

    def test_join_inflight_positions(self):
        from threading import Thread
        entered, release = l.Event(), l.Event()
        calls = []
        def respond(label, symbol):
            calls.append(label)
            entered.set()
            release.wait(2)
            return [{"symbol":"ag2701"}]
        l.trader.query = respond
        with patch.multiple(l, query=REAL_QUERY, last_query=-10., query_ms={},
                            account_ready=False, defer_until=0):
            worker = Thread(target=l.read_positions, kwargs={"background":True})
            worker.start()
            self.assertTrue(entered.wait(1))
            self.assertFalse(l.positions_idle.is_set())
            timing = {}
            original = l.positions_idle.wait
            def join(timeout):
                release.set()
                return original(timeout)
            with patch.object(l.positions_idle, "wait", join):
                rows, _ = l.read_positions(timing=timing, symbol="ag2701")
            worker.join(2)
            self.assertIn("joined_ms", timing)
            self.assertEqual(rows[0]["symbol"], "ag2701")
            self.assertEqual(calls, ["positions"])

    def test_expiry(self):
        l.position_snapshot = l.monotonic()-4, []
        l.read_positions()
        self.assertEqual(self.calls, 1)

    def test_concurrent_event_rejects_snapshot(self):
        def query(*args, **kwargs):
            l.trader.order_events.put(("order", "external", 0))
            return []
        with patch.object(l, "query", query):
            _, version = l.read_positions()
        self.assertNotEqual(version, l.position_version)
        self.assertIsNone(l.position_snapshot)

    def test_frozen(self):
        rows = [dict(position=1, frozen=1, hedge="1", direction="2", bucket="1")]
        self.assertRaises(ValueError, l.action_for, "sell", "auto", 1, rows)

    def test_history_merge(self):
        l.trader.front_id, l.trader.session_id = 2, 3
        l.journal["4"] = dict(ref="4", side="sell", symbol="ag2702", status="0",
                              bucket="today", price=9900, lots=1, filled=1,
                              fills=[dict(id="1", price=9900, lots=1, time="10:30:25")])
        l.account = l.live_account()
        self.assertEqual(l.account["orders"][0][4:7], ["0", "1", "3"])
        self.assertEqual(len(l.account["trades"]), 1)
        self.assertEqual(l.live_account(), l.account)

    def test_reconnect_only_when_idle(self):
        l.trader.process = SimpleNamespace(poll=lambda: 4)
        l.trader.config = {}
        with patch.object(l, "NativeTrader") as factory, patch.object(l, "password_for"), \
                patch.object(l, "account_ready", True), patch.object(l, "events", []), \
                patch.object(l, "query_ms", {}):
            l.journal["1"] = {"status": "sent"}
            self.assertFalse(l.reconnect())
            l.journal.clear()
            l.account["orders"] = [["", "", "", "", "3"]]
            self.assertFalse(l.reconnect())
            factory.assert_not_called()
            l.account.clear()
            self.assertTrue(l.reconnect())
            self.assertFalse(l.account_ready)
            factory.return_value.place_limit.assert_not_called()

class FundsTest(unittest.TestCase):
    def test_priority_and_racing_cancel(self):
        fake = SimpleNamespace(order_events=Queue())
        calls = []
        def respond(label, symbol):
            calls.append(label)
            if len(calls) == 1:
                fake.order_events.put(("order", "7", "5", 0, 0, l.monotonic()))
            return [{"frozen_margin": 500 if len(calls)==1 else 0}]
        fake.query = respond
        with patch.multiple(l, trader=fake, account_ready=True, account={}, journal={},
                            refresh_positions=l.Event(), last_query=-10., query_ms={},
                            position_snapshot=None, position_version=0, funds_version=0):
            fake.order_events.put(("order", "7", "3", 0, 1, l.monotonic()))
            with self.assertRaises(l.FundsDue):
                l.query("positions", background=True)
            l.read_funds()
            self.assertNotEqual(l.position_version, l.funds_version)
            l.last_query = -10.
            l.read_funds()
            self.assertEqual(l.position_version, l.funds_version)
            self.assertEqual(l.account["funds"][0]["frozen_margin"], 0)
            self.assertEqual(calls, ["funds", "funds"])

    def test_retry_only_on_query_busy(self):
        from unittest.mock import Mock
        fake = SimpleNamespace(query=Mock(side_effect=[l.QueryBusy("-3"), [], []]))
        with patch.object(l,"trader",fake), patch.object(l,"sleep") as wait:
            l.query("positions")
            l.query("funds")
            wait.assert_called_once_with(.04)
            self.assertEqual(fake.query.call_count,3)

    def test_bridge_fields(self):
        bridge = l.NativeTrader({})
        rows = [("A", "1000 800 100 5 6 98 2".split())]
        with patch.object(bridge, "_command", return_value="1"), patch.object(bridge, "_wait", return_value=(["1"], rows)):
            a = bridge.query("funds", "")[0]
            self.assertEqual((a["margin"], a["frozen_margin"], a["frozen_commission"]), (100,98,2))

class TapeTest(unittest.TestCase):
    def test_recent_volume(self):
        book = None
        def quote(volume, last):
            nonlocal book
            new = dict(status="quoted", volume=volume, last=last, bid=[[99, 2]], ask=[[100, 1]])
            new["tape"] = l.update_tape(book, new)
            book = new
            return new["tape"]
        self.assertEqual(quote(1000, 99), [])
        self.assertEqual(quote(1003, 100), [[100, 3, "buy"]])
        self.assertEqual(quote(1003, 100), [[100, 3, "buy"]])
        self.assertEqual(quote(1004, 100)[0], [100, 1, "buy"])
        self.assertEqual(quote(1009, 99)[0], [99, 5, "sell"])
        for volume in range(1010, 1050):
            quote(volume, 99)
        self.assertEqual(len(book["tape"]), 32)
        self.assertEqual(quote(0, 99), [])

class ReplaceTest(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self.reply = "5"
        self.symbol = l.SYMBOLS[0]
        def place(*args, **kwargs):
            self.calls.append(("place", args[2], args[3]))
            return str(len(self.calls))
        def cancel(*args):
            self.calls.append(("cancel", args[-1]))
            if self.reply:
                fake.order_events.put(("order",args[-1],self.reply,int(self.reply=="0"),0,l.monotonic()))
        fake = SimpleNamespace(online=True, front_id=1, session_id=1, order_events=Queue(),
                               begin_limit=lambda *a, **kw: (place(*a, **kw), ()),
                               finish_limit=lambda ticket: 0, cancel=cancel)
        book = dict(stamp=l.datetime.now(l.TZ).isoformat(), lower=90, upper=110)
        override = patch.multiple(l,trader=fake,account_ready=True,account={},journal={},events=[],
                                  books={self.symbol:book},refresh_positions=l.Event(),
                                  position_snapshot=None,position_version=0,defer_until=0)
        override.start()
        self.addCleanup(override.stop)
        self.client = l.app.test_client()

    def send(self, side, price, ref=None):
        response=self.client.post("/api/order",base_url=l.ORIGIN,headers={"Origin":l.ORIGIN},
            json=dict(symbol=self.symbol,side=side,mode="open",price=price,lots=1,replace_ref=ref))
        if response.status_code==200:
            l.trader.order_events.put(("order",response.json["ref"],"3",0,1,l.monotonic()))
            l.track_changes()
        return response.status_code

    def test_stream_inputs_follow_reports_and_cancel_request(self):
        with patch.object(l, "active_query", "funds"):
            self.assertEqual(self.send("buy",98),200)
        self.assertEqual(l.events[-1]["query_at_send"], "funds")
        before = l.stream_inputs()
        self.assertEqual(before, l.stream_inputs())
        with patch.object(l, "active_query", "positions"):
            result = self.client.post("/api/cancel/1", base_url=l.ORIGIN,
                headers={"Origin":l.ORIGIN}, json={})
        self.assertEqual(result.status_code, 200)
        pending = l.stream_inputs()
        self.assertNotEqual(before, pending)
        l.track_changes()
        self.assertNotEqual(pending, l.stream_inputs())
        self.assertEqual(l.events[-1]["query_at_send"], "positions")

    def test_stream_inputs_track_account_and_book_replacement(self):
        initial = l.stream_inputs()
        l.account = {"funds":[{"available":100}]}
        funds = l.stream_inputs()
        self.assertNotEqual(initial, funds)
        l.books[self.symbol] = {**l.books[self.symbol], "last":101}
        self.assertNotEqual(funds, l.stream_inputs())

    def test_both_sides_and_replace(self):
        self.assertEqual(self.send("buy",98),200)
        self.assertEqual(self.send("sell",103),200)
        self.assertEqual(self.send("buy",99,"1"),200)
        self.assertEqual(self.calls[-2:],[("cancel","1"),("place","buy_open",99)])
        self.assertEqual(l.journal["2"]["status"],"3")
        self.assertTrue(l.events[-2]["silent"])
        self.assertEqual(l.events[-1]["kind"],"working")
        self.assertEqual(self.send("sell",102,"2"),200)
        self.assertEqual(self.calls[-2:],[("cancel","2"),("place","sell_open",102)])

    def test_open_cancel_and_fill_scope(self):
        with patch.object(l, "query", return_value=[]) as query:
            l.read_positions()
            self.assertEqual(self.send("buy",98),200)
            l.read_positions(symbol=self.symbol)
            self.assertEqual(self.send("buy",99,"1"),200)
            l.read_positions(symbol=self.symbol)
            self.assertEqual(query.call_count,1)
            l.trader.order_events.put(("order","3","0",1,0,l.monotonic()))
            l.read_positions(symbol=l.SYMBOLS[1])
            self.assertEqual(query.call_count,1)
            l.trader.order_events.put(("trade","3","T1",99,1,"day","time",l.monotonic()))
            rows, _ = l.read_positions(symbol=self.symbol)
            self.assertEqual(query.call_count,1)
            self.assertEqual(rows[0]["position"],1)
            self.assertEqual(l.action_for("sell","auto",1,rows),("sell_close","today"))

    def test_local_close_and_release(self):
        row=dict(symbol=self.symbol, direction="2",bucket="1",hedge="1",position=2,today=2,frozen=0)
        l.position_snapshot=l.monotonic(),[row]
        with patch.object(l,"query",side_effect=AssertionError("unexpected query")):
            with l.query_lock, l.lookup_lock, l.order_locks[l.SYMBOLS[1]]:
                result=self.client.post("/api/order",base_url=l.ORIGIN,headers={"Origin":l.ORIGIN},
                    json=dict(symbol=self.symbol,side="sell",mode="auto",price=101,lots=2))
            self.assertEqual(result.json["action"],"sell_close")
            self.assertEqual(l.account["positions"][0]["frozen"],2)
            for status, frozen in [("1",1),("5",0)]:
                l.trader.order_events.put(("order","1",status,1,1,l.monotonic()))
                l.track_changes()
                pos=l.account["positions"][0]
                self.assertEqual((pos["position"],pos["frozen"]),(1,frozen))

    def test_close_requires_fresh_frozen_lots(self):
        with patch.object(l, "query", return_value=[]) as query:
            l.read_positions()
            l.journal["8"]=dict(symbol=self.symbol, action="sell_close", status="sent",
                                filled=0, _received=l.monotonic(), rested=True)
            l.trader.order_events.put(("order","8","3",0,1,l.monotonic()))
            l.read_positions(symbol=self.symbol)
            self.assertEqual(query.call_count,2)

    def test_slow_local_ack_allows_other_cancel(self):
        from concurrent.futures import ThreadPoolExecutor
        self.assertEqual(self.send("buy",98),200)
        waiting, release = l.Event(), l.Event()
        def finish(ticket):
            waiting.set()
            if not release.wait(3):
                raise TimeoutError()
            return 0
        l.trader.finish_limit = finish
        other = l.SYMBOLS[1]
        l.books[other] = l.books[self.symbol]
        with ThreadPoolExecutor(2) as pool:
            future=pool.submit(l.app.test_client().post,"/api/order",base_url=l.ORIGIN,
                headers={"Origin":l.ORIGIN},json=dict(symbol=other,mode="open",side="buy",price=98,lots=1))
            try:
                self.assertTrue(waiting.wait(1))
                cancel=pool.submit(self.client.post,"/api/cancel/1",base_url=l.ORIGIN,
                                   headers={"Origin":l.ORIGIN},json={})
                self.assertEqual(cancel.result(timeout=1).status_code,200)
                self.assertFalse(future.done())
            finally:
                release.set()
            self.assertEqual(future.result().status_code,200)

    def test_local_reject_releases_reservation(self):
        l.position_snapshot=l.monotonic(),[dict(symbol=self.symbol, direction="2",
            bucket="1",hedge="1",position=1,today=1,frozen=0)]
        l.trader.finish_limit=lambda ticket: -3
        response=self.client.post("/api/order",base_url=l.ORIGIN,headers={"Origin":l.ORIGIN},
            json=dict(symbol=self.symbol,side="sell",mode="close",price=101,lots=1))
        self.assertEqual(response.status_code,503)
        self.assertEqual(l.journal["1"]["status"],"reject")
        self.assertEqual(l.account["positions"][0]["frozen"],0)
        self.assertEqual(len(self.calls),1)

    def test_no_resend_on_timeout(self):
        def fail(ticket):
            raise TimeoutError()
        l.trader.finish_limit=fail
        self.assertEqual(self.send("buy",98),503)
        self.assertFalse(l.account_ready)
        self.assertEqual(l.journal["1"]["status"],"sent")
        self.assertEqual(len(self.calls),1)

    def test_race(self):
        self.send("buy",98)
        self.reply="0"
        self.assertEqual(self.send("buy",99,"1"),409)
        self.assertEqual(len(self.calls),2)

    def test_no_cancel_on_invalid_or_stale(self):
        self.send("buy",98)
        for args in [("buy",98,"1"),("buy",99,"7"),("buy",111,"1"),("sell",97,None)]:
            self.assertEqual(self.send(*args),409)
        self.assertEqual(len(self.calls),1)

    def test_timeout(self):
        self.send("buy",98)
        self.reply=None
        with patch.object(l,"monotonic",side_effect=range(100)):
            self.assertEqual(self.send("buy",99,"1"),409)
        self.assertEqual(len(self.calls),2)

class PositionCostTest(unittest.TestCase):
    def test_remaining_open_cost(self):
        bridge = l.NativeTrader({})
        rows = [("POS", "ag2701 SHFE 2 1 2 1 0 1 294000".split())]
        with patch.object(bridge, "_command", return_value="1"), patch.object(bridge, "_wait", return_value=(["1"], rows)):
            self.assertEqual(bridge.query("positions", "")[0]["open_cost"], 294000)

class TimingTest(unittest.TestCase):
    def test_delay_attribution(self):
        bridge = l.NativeTrader({}, timed_events=True)
        bridge.process = SimpleNamespace(stdout=[
            "TRACE B 9 10.001 10.002", "ORDER 9 3 0 1 10.052",
            "TRACE X 9 11.001 11.002", "ORDER 9 5 0 1 12.654"])
        row = dict(ref="9", symbol="ag2701", status="sent", side="buy",
                   action="buy_open", price=90, bucket=None, filled=0, fills=[],
                   _received=10., click_id="b", _cancel=(11., "x"))
        with patch("native_trader.monotonic",side_effect=[10.053,12.655]), patch.multiple(
                l, trader=bridge, journal={"9":row}, events=[], position_snapshot=None,
                refresh_positions=l.Event(), position_version=0, quiet_until=0.):
            bridge._read()
            l.track_changes()
            self.assertEqual(l.events[-1]["ms"],1655)
            self.assertEqual(row["cancel_trace"],dict(before_api=1., api_call=1.,
                             await_callback=1652., readback=1.))
            self.assertEqual(row["first_trace"]["await_callback"],50.)

    def test_local_replies_match_request_even_reversed(self):
        bridge=l.NativeTrader({},timed_events=True)
        with patch.object(bridge,"_write"):
            _,first=bridge.begin_limit("ag2701","SHFE","buy_open",98,1)
            _,second=bridge.begin_limit("ag2702","SHFE","buy_open",97,1)
            _,lost=bridge.begin_limit("ag2703","SHFE","buy_open",96,1)
        bridge.process=SimpleNamespace(stdout=[f"LOCAL {second[0]} -3",f"LOCAL {first[0]} 0"])
        bridge._read()
        self.assertEqual(bridge.finish_limit(first),0)
        self.assertEqual(bridge.finish_limit(second),-3)
        self.assertRaises(RuntimeError,bridge.finish_limit,lost)
        self.assertFalse(bridge.pending_limits)

    def test_final_confirmation_has_own_timing(self):
        row={"ref":"1","_received":10.}
        with patch.object(l,"trader",SimpleNamespace(request_times={("B","1"):(10.001,10.002)})):
            l.report_timing(row,"a",10.052,10.053)
            l.report_timing(row,"3",10.720,10.721)
            self.assertEqual(row["first_trace"]["await_callback"],50.)
            self.assertEqual(row["ack_trace"]["await_callback"],718.)

    def test_legacy_report(self):
        bridge = l.NativeTrader({}, timed_events=True)
        bridge.process = SimpleNamespace(stdout=["ORDER 9 5 0 1"])
        bridge._read()
        self.assertEqual(bridge.order_events.get_nowait()[:-1],("order","9","5",0,1,""))

class OfflineTest(unittest.TestCase):
    def test_silver_sessions(self):
        for stamp, expected in [
            ("2026-12-24 19:38",False), ("2026-12-24 20:55",True),
            ("2026-12-25 09:00",True), ("2026-12-25 10:15",False),
            ("2026-12-25 10:30",True), ("2026-12-25 11:30",False),
            ("2026-12-25 13:30",True), ("2026-12-25 15:00",False),
            ("2026-12-26 02:29",True), ("2026-12-26 02:30",False),
            ("2026-12-26 21:00",False), ("2026-12-28 01:00",False),
            ("2026-12-31 21:00",False), ("2027-01-01 10:00",False),
            ("2027-01-04 08:55",True), ("2027-02-04 21:30",False)
        ]:
            self.assertEqual(l.silver_session(l.datetime.fromisoformat(stamp)),expected,stamp)

    def test_login_failure_keeps_web_available(self):
        with patch.multiple(l, trader=None, account_ready=False, connection_phase="connecting",
                            account={},journal={},events=[]), patch.object(l,"LOCAL") as local:
            local.__truediv__.return_value.read_text.side_effect=FileNotFoundError()
            l.connect_account()
            client=l.app.test_client()
            for in_session,expected in [(False,"closed"),(True,"error")]:
                with patch.object(l,"silver_session",return_value=in_session):
                    with client.get("/?practice=1") as response:
                        self.assertEqual(response.status_code,200)
                    state=client.get("/api/state").json
                    self.assertFalse(state["connected"])
                    self.assertEqual(state["connection"],expected)
                    response=client.post("/api/order",base_url=l.ORIGIN,headers={"Origin":l.ORIGIN},
                        json=dict(symbol="ag2701",side="buy",price=9800,lots=1,mode="open"))
                    self.assertEqual(response.status_code,409)
