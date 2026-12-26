"""5351 startup integration without connecting to the market."""
import subprocess
import sys
from pathlib import Path


def test_standalone_registers_trend_without_moving_reminder_data():
    source = Path(__file__).resolve().parent
    script = r'''
import runpy, sys, threading, flask
from pathlib import Path
threading.Thread.start = lambda self: None
import werkzeug.serving, unittest.mock as mock
http = mock.MagicMock()
http.__enter__.return_value.handle_request.side_effect = AssertionError("unexpected server loop")
werkzeug.serving.make_server = lambda *args, **kwargs: http
exists = Path.exists
Path.exists = lambda p: True if p.name == "stop" else exists(p)
sys.path.insert(0, sys.argv[1])
ns = runpy.run_path(str(Path(sys.argv[1]) / 'server.py'), run_name='__main__')
client = ns['app'].test_client()
assert b'STRUCTURE_STANDALONE_TREND=true' in client.get('/').data
assert client.get('/api/trend').status_code == 200
assert client.get('/api/trend/history?date=2026-12-06').status_code == 200
assert client.get('/api/workspace-events').status_code == 200
assert client.get('/indicator/workspace.js').status_code == 200
assert Path(ns['reminder'].PATH).as_posix().endswith('runtime/structure-reminder.json')
assert ns['trend_workspace'].trend_history_path.parent == Path(sys.argv[1]) / 'data'
'''
    result = subprocess.run([sys.executable, '-c', script, str(source)], text=True, capture_output=True, timeout=20)
    assert result.returncode == 0, result.stderr

