"""白银专用录制：ag 全部未到期期货（近月到远月），加期权 8 个（全部月份里看涨、看跌各取当日成交前 4），
每 10 秒按成交量重选，排名一变就换：新进前 4 的开始录，掉出的停止录。启动即开始录，Ctrl+C 停止。

文件写到 data/flow/flow_*.jsonl.gz 和 data/records/rec_*.jsonl，回放页（replay_view.py，5348）直接能看；
重选时两份文件各写一行 scope（当时在录的期权）。
设置独立放在 data/ag_capture/，不改 5340 的 data/settings.json；门槛参考从 data/day_ref.json 复制一份使用，不回写。
不下单，不开网页。与 5340 同时运行会占两个天勤连接。

运行（项目根目录）：python -u backend/analysis/record_ag.py
"""
from __future__ import annotations

import json
import shutil
import signal
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import engine as eng  # noqa: E402
from recorder import FlowRecorder, Recorder  # noqa: E402
from thresholds import Thresholds  # noqa: E402

CODE = "ag"
HOME = eng.ROOT / "data" / "ag_capture"
eng.OPTION_REPICK_SEC = 10     # 期权按成交量重选的间隔（引擎默认 30 秒）


def main() -> None:
    HOME.mkdir(parents=True, exist_ok=True)
    settings = HOME / "settings.json"
    settings.write_text(json.dumps({"products": [{"exchange": "SHFE", "code": CODE}]}, ensure_ascii=False), encoding="utf-8")
    day_ref = HOME / "day_ref.json"
    if eng.DAY_REF_PATH.exists():
        shutil.copyfile(eng.DAY_REF_PATH, day_ref)

    engine = eng.LiveEngine(settings_path=settings)
    engine.thresholds = Thresholds(day_ref)

    def allowed(symbol: str) -> bool:
        market = engine.markets.get(symbol)
        if market is None or market.product != CODE:
            return False
        if market.kind == "future":
            return True
        product = engine.products.get(CODE)
        return product is not None and symbol in product.options   # 只录当前成交前 4 的看涨 / 看跌

    engine.recorder = Recorder(eng.RECORD_DIR, allow=allowed)
    engine.flow = FlowRecorder(eng.FLOW_DIR, allow=allowed)
    signal.signal(signal.SIGTERM, lambda *_: (_ for _ in ()).throw(KeyboardInterrupt))
    engine.start()

    print("连接天勤，订阅白银……", flush=True)
    last = None
    try:
        while not engine.markets:
            if engine.error:
                print(f"  {engine.error}", flush=True)
            time.sleep(2)
        time.sleep(3)
        engine.set_recording(True)
        print(f"开始录制：{engine.flow.path}（Ctrl+C 停止）", flush=True)
        tick = 0
        while True:
            time.sleep(2)
            tick += 1
            product = engine.products.get(CODE)
            options = list(product.options) if product else []
            if options != last:                       # 排名变了：记一行，终端也提示
                last = options
                engine.flow.write({"t": "scope", "wall_time": time.strftime("%H:%M:%S"), "options": options})
                engine.recorder.write({"ev": "scope", "options": options})
                names = [s.split(".")[-1] for s in options]
                print(f"{time.strftime('%H:%M:%S')} 期权更新：{' '.join(names) or '等待挑选'}", flush=True)
            if tick % 15 == 0:
                fut = sum(1 for m in list(engine.markets.values()) if m.product == CODE and m.kind == "future")
                st = engine.flow.status()
                print(f"{time.strftime('%H:%M:%S')} 主力 {(product.main.split('.')[-1] if product and product.main else '-')}"
                      f" | 期货 {fut} | 期权 {len(options)} | {st['rows']} 行 {st['mb']}MB"
                      f"{'' if engine.connected else ' | 断线：' + engine.error}", flush=True)
    except KeyboardInterrupt:
        pass
    finally:
        engine.set_recording(False)
        engine.stop()
        print(f"已停止：{engine.flow.path}", flush=True)


if __name__ == "__main__":
    main()

