"""Exercise startup, local HTTP resources and shutdown without login."""
import subprocess, sys, time
from urllib.request import urlopen
from pathlib import Path
root = Path(__file__).resolve().parents[1]
cmd = [sys.executable, "-X", "utf8", "main.py"]
with subprocess.Popen(cmd + ["--offline"], cwd=root) as p:
    try:
        for port, path in [(5353,"/"),(5353,"/classic"),(5353,"/api/expiry-switches"),(5353,"/Quant/charts/workspace.js"),(5353,"/Quant/baseline/desk.html"),(5353,"/Structure_analyse/spread/workspace.js"),(5351,"/"),(5351,"/api/trend"),(5340,"/")]:
            for i in range(50):
                assert p.poll() is None
                try:
                    with urlopen(f"http://127.0.0.1:{port}{path}",timeout=3) as res:
                        assert res.status == 200 and res.read()
                    break
                except ConnectionRefusedError:
                    time.sleep(.3)
                except OSError as exc:
                    if getattr(exc,"code",None) or i==49: raise
                    time.sleep(.3)
            else:
                raise TimeoutError(path)
    finally:
        if p.poll() is None:
            subprocess.run(cmd + ["stop"],cwd=root,check=True)
            assert p.wait(timeout=12)==0
