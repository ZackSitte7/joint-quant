"""Import a private SimNow handoff on Windows. Never log credentials."""
import base64
import json
import sys
from pathlib import Path
from cryptography.fernet import Fernet
from dotenv import set_key
root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root / "adapters"))
import credentials

def install(key):
    bundle = root / "config" / "simulation.enc"
    payload = json.loads(Fernet(key.strip()).decrypt(bundle.read_bytes()))
    local = credentials.LOCAL
    (local / "td").mkdir(parents=True, exist_ok=True)
    for name in ("bridge.exe", "thosttraderapi_se.dll"):
        (local / name).write_bytes(base64.b64decode(payload[name]))
    cfg = payload["config"]
    (local / "simnow.json").write_text(json.dumps(cfg), encoding="utf8")
    credentials.save_password(cfg, payload["password"])
    for name in ("TQSDK_USERNAME", "TQSDK_PASSWORD"):
        set_key(root / ".env", name, payload[name])
    assert credentials.password_for(cfg) == payload["password"]

if __name__ == "__main__":
    from getpass import getpass
    if (root / ".env").exists() or (credentials.LOCAL / "simnow.json").exists():
        if input("Replace existing simulation credentials? [y/N] ").lower() != "y":
            sys.exit(1)
    install(getpass("Quant deployment key: "))
    print("Simulation credentials installed.")
