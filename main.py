"""Windows entry point. Each service owns its Flask app and imports."""
import sys, os, subprocess, socket, time, webbrowser, runpy
from pathlib import Path


ROOT = Path(__file__).resolve().parent
RUN = ROOT / "runtime"
STOP = RUN / "stop"
SERVICES = {5351:"frontend/charts/server.py",5340:"backend/analysis/server.py",5353:"backend/trading/ladder.py"}

def worker(port):
    path = ROOT / SERVICES[port]
    sys.path[:0] = [str(path.parent)] + [str(ROOT / p) for p in ("backend","strategies","adapters")]
    if "--offline" in sys.argv:
        # No quote workers, account sessions or strategy threads in smoke tests.
        if port == 5351:
            os.environ["QUANT_OFFLINE"] = "1"
            runpy.run_path(str(path),run_name="__main__")
            return
        if port == 5353:
            import ladder
            app = ladder.app
            from strategies import engine
            from unittest.mock import patch
            with patch.object(engine.expiry_options, "Thread"):
                engine.install(ladder)
        else:
            app = runpy.run_path(str(path))["app"]
        app.run(host="127.0.0.1", port=port, use_reloader=False)
    else:
        runpy.run_path(str(path),run_name="__main__")

def listening(port):
    with socket.socket() as sock:
        sock.settimeout(.25)
        return sock.connect_ex(("127.0.0.1",port)) == 0

def start():
    import msvcrt
    lock = (RUN / "instance.lock").open("a+b")
    msvcrt.locking(lock.fileno(),msvcrt.LK_NBLCK,1)
    offline = "--offline" in sys.argv
    ports = list(SERVICES)
    for port in ports:
        if listening(port):
            raise SystemExit(f"Port {port} already in use")
    STOP.unlink(missing_ok=True)
    workers = []
    try:
        for port in ports:
            workers.append(subprocess.Popen([sys.executable,"-X","utf8",__file__,"worker",str(port),
                *(["--offline"] if offline else [])],cwd=ROOT))
        ready = False
        while not STOP.exists():
            if any(p.poll() is not None for p in workers):
                raise SystemExit("Quant worker stopped unexpectedly")
            if not ready and all(map(listening,ports)):
                ready = True
                print("Quant ready",flush=True)
                if not offline:
                    webbrowser.open("http://127.0.0.1:5353/")
            time.sleep(.4)
    except KeyboardInterrupt:
        pass
    finally:
        STOP.touch()
        for p in reversed(workers):
            try:
                p.wait(timeout=4 if not offline else .1)
            except subprocess.TimeoutExpired:
                p.terminate()
                p.wait()
        STOP.unlink(missing_ok=True)
        lock.close()

if __name__ == "__main__":
    RUN.mkdir(exist_ok=True)
    if sys.argv[1:2] == ["stop"]:
        STOP.touch()
    elif sys.argv[1:2] == ["worker"]:
        worker(int(sys.argv[2]))
    else:
        start()
