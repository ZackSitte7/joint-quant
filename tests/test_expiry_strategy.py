"""Offline scenarios: no bridge, external quotes, or account."""
import tempfile
from datetime import datetime
from pathlib import Path
from threading import Lock
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import patch

from flask import Flask, jsonify
from expiry_options import strategy

FUT="CZCE.PX702"
C=FUT+"C8300"
P=FUT+"P8100"
GROUP=dict(series=FUT,expiry="2026-12-25",underlying=FUT,
           options=[[C,"C",8300],[P,"P",8100],[FUT+"C8000","C",8000],
                    [FUT+"C8500","C",8500],[FUT+"P7900","P",7900],[FUT+"P8000","P",8000]])
AT="2026-12-22 09:00"


class StrategyTests(TestCase):
    def test_schedule(self):
        self.assertEqual(strategy.schedule(GROUP),AT)
        self.assertEqual(strategy.schedule(dict(GROUP,expiry="2026-10-12")),"2026-09-30 09:00")

    def test_selection(self):
        q={s:{"price":v} for s,v in zip([FUT,C,P,FUT+"C8000",FUT+"C8500",FUT+"P7900",FUT+"P8000"],
                                       [8200,90,80,99,100,10,70])}
        self.assertEqual(strategy.choose(GROUP,q),[C,P])
        q[C]["price"]=10
        self.assertEqual(strategy.choose(GROUP,q),[])

    def test_exits(self):
        for high,low,reason in [(90,98,"阶段回撤"),(70,100,"阶段回撤"),(100,150,"止损"),(100,20,"止盈")]:
            job={"entry":{"price":100}}
            self.assertIsNone(strategy.risk(job,[high/2]*2))
            self.assertEqual(strategy.risk(job,[low/2]*2),reason)
        self.assertEqual(strategy.risk(job,[0,80]),"单腿归零")

    def setUp(self):
        self.enterContext(patch.object(strategy,"enabled",set()))
        self.enterContext(patch.object(strategy,"jobs",{}))
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.enterContext(patch.object(strategy,"ROOT",Path(tmp.name)))
        self.enterContext(patch.object(strategy.workspace,"calendar_data",[GROUP]))
        self.clock=self.enterContext(patch.object(strategy,"datetime",wraps=datetime))
        self.preview=self.enterContext(patch.object(strategy,"preview",return_value=[C,P]))
        self.clock.now.return_value=datetime.fromisoformat(AT+":04+08:00")
        self.job=dict(series=FUT,state="armed",at=AT)
        self.sent=[]
        self.account={}
        self.engine=SimpleNamespace(app=Flask(__name__),trade_lock=Lock(),track_changes=lambda:None,
            subscribe_codes=lambda codes:[],account_ready=True,trader=SimpleNamespace(online=True),
            quote_error=lambda *args:None, valid_tick=lambda *args:True, live_account=lambda:self.account,
            journal={},place_order=self.place,books={s.split(".")[1]:dict(stamp=AT+":02",last=55,
            valid_last=True,bid=[[54,1]],ask=[[56,1]]) for s in (C,P)})

    def place(self,data):
        self.sent.append(data)
        ref=str(len(self.sent))
        self.engine.journal[ref]=dict(symbol=data["symbol"],click_id=data["click_id"],status="0",fills=[dict(price=data["price"],time="09:00:05")])
        return jsonify(ref=ref)

    def test_cycle(self):
        step=lambda:strategy.step(self.job,self.engine)
        step()
        self.assertEqual([(r["mode"],r["side"],r["price"],r["lots"]) for r in self.sent],[("open","sell",54,1)]*2)
        step()
        self.assertEqual(self.job["entry"]["price"],108)
        self.assertEqual(self.job["entry"]["ts"],self.clock.now.return_value.timestamp()+1)
        self.account["positions"]=[dict(symbol=s,position=1,frozen=0,direction="3") for s in self.engine.books]
        for b in self.engine.books.values():
            b.update(last=9,ask=[[10,1]])
        step()
        step()
        self.assertEqual(self.job["state"],"done")
        self.assertEqual(self.job["exit"]["price"],20)
        self.assertEqual([(r["mode"],r["side"],r["price"]) for r in self.sent[2:]],[("close","buy",10)]*2)

    def test_missed(self):
        self.clock.now.return_value=datetime.fromisoformat(AT+":04+08:00").replace(minute=1)
        strategy.step(self.job,self.engine)
        self.assertEqual(self.job["state"],"missed")
        self.assertFalse(self.sent)

    def test_partial(self):
        strategy.step(self.job,self.engine)
        self.engine.journal["2"].update(status="reject",fills=[])
        strategy.step(self.job,self.engine)
        self.assertEqual(self.job["state"],"review")
        self.assertNotIn("entry",self.job)

    def test_api(self):
        self.engine.ORIGIN="http://127.0.0.1:5353"
        self.clock.now.return_value=datetime.fromisoformat("2026-12-21T09:00:00+08:00")
        self.enterContext(patch.object(strategy,"jobs",{}))
        worker=self.enterContext(patch.object(strategy,"Thread"))
        strategy.install(self.engine)
        client=self.engine.app.test_client()
        url="/api/expiry-plan?series="+FUT
        self.assertEqual(client.get(url).json["state"],"off")
        self.assertEqual(client.post(url,json={"action":"arm"}).status_code,403)
        def post(action):
            return client.post(url,base_url=self.engine.ORIGIN,headers={"Origin":self.engine.ORIGIN},
                               json={"action":action})
        self.assertEqual(post("arm").json["state"],"armed")
        self.assertEqual(post("arm").status_code,409)
        worker.return_value.start.assert_called_once()
        self.assertEqual(post("stop").json["state"],"off")
        self.assertFalse(self.sent)

    def test_px_after_weekend(self):
        group=dict(GROUP, expiry="2026-12-29")
        for when,expected in [
            ("2026-12-23 13:00","2026-12-24 09:00"),
            ("2026-12-25 08:50","2026-12-25 09:00"),
            ("2026-12-25 23:08","2026-12-28 09:00"),
            ("2026-12-28 09:00","2026-12-28 09:00"),
            ("2026-12-28 09:01",None),("2026-12-29 08:59",None)]:
            self.assertEqual(strategy.next_open(group,datetime.fromisoformat(when)),expected)

    def test_restart_and_rollover(self):
        strategy.set_enabled("CZCE.PX",True)
        strategy.enabled.clear()
        worker=self.enterContext(patch.object(strategy,"Thread"))
        strategy.install(self.engine)
        self.assertIn("CZCE.PX",strategy.enabled)
        future=dict(GROUP,series="CZCE.PX703",expiry="2027-01-22")
        now=datetime.fromisoformat("2026-12-23T09:00:04+08:00")
        self.clock.now.return_value=now
        self.assertTrue(strategy.summary(future,now)["enabled"])
        self.assertFalse(strategy.summary(dict(future,series="CZCE.SR703"),now)["enabled"])
        strategy.scan(self.engine,now)
        strategy.scan(self.engine,now)
        self.assertEqual(worker.call_count,2) # monitor and exactly one execution
        for book in self.engine.books.values():
            book["stamp"]="2026-12-23 09:00:03"
        job=strategy.jobs[FUT]
        strategy.step(job,self.engine)
        self.assertEqual(len(self.sent),2)
        job["state"]="done"
        strategy.scan(self.engine,now.replace(day=24))
        self.assertEqual(worker.call_count,2)

    def test_switch_off(self):
        strategy.set_enabled("CZCE.PX",True)
        strategy.set_enabled("CZCE.PX",False)
        self.enterContext(patch.object(strategy,"Thread"))
        strategy.install(self.engine)
        strategy.scan(self.engine,self.clock.now.return_value)
        self.assertFalse(strategy.enabled)
        self.assertFalse(strategy.jobs)

    def test_conflict(self):
        self.account["positions"]=[dict(symbol="PX702P8100",position=1)]
        strategy.step(self.job,self.engine)
        self.assertFalse(self.sent)
        self.assertEqual(self.job["state"],"review")
