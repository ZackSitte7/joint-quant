"""Offline coverage for the Baseline frontend. No account or SDK connections."""
import asyncio
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import ladder
from api import workspace


class WorkspaceTest(unittest.TestCase):
    def setUp(self):
        self.client = ladder.app.test_client()

    def test_entrypoints(self):
        self.assertEqual(self.client.get("/").location, "/Quant/baseline/index.html")
        for url, label in [("/classic",b"ladder.js"),("/?practice=1",b"practice.js"),
                           ("/Quant/baseline/index.html",b"live.js"),
                           ("/Quant/baseline/desk.html",b"mode.js")]:
            with self.client.get(url) as response:
                self.assertEqual(response.status_code,200)
                self.assertIn(label,response.data)

    def test_only_assets(self):
        for path in ("/Quant/baseline/README.md","/Structure_analyse/spread/server.py",
                     "/api/unknown","/api/bars?symbol=unknown&period=300"):
            self.assertGreaterEqual(self.client.get(path).status_code,400)
        self.assertGreaterEqual(self.client.post("/api/bars").status_code,400)

    def test_calendar(self):
        class FakeApi:
            async def query_symbol_info(self, codes):
                rows=[SimpleNamespace(instrument_id=c,expire_datetime=1798181700,
                    underlying_symbol="SHFE.ag2702" if "ag" in c else "DCE.i2705") for c in codes]
                return SimpleNamespace(itertuples=lambda: iter(rows))
        symbols={"SHFE.ag2702","DCE.i2705","DCE.i2705-P-750","SHFE.ag2702P9000","SHFE.ag2702C9000"}
        with patch.object(workspace,"calendar_data",None):
            self.assertFalse(self.client.get("/api/expiries").json["ready"])
            asyncio.run(workspace.load_calendar(FakeApi(),symbols))
            data=self.client.get("/api/expiries").json
            self.assertTrue(data["direct_charts"])
            self.assertEqual(len(data["groups"]),2)
            self.assertEqual(data["groups"][0]["options"][0],["DCE.i2705-P-750","P",750])
            self.assertEqual(data["groups"][1]["underlying"],"SHFE.ag2702")
            self.assertEqual(len(data["groups"][1]["options"]),2)

