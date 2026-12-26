"""User-supplied credentials; never print credential values or inherit stale ones."""
import os
from pathlib import Path


def env_path():
    return Path(os.environ.get('LARGE_ORDER_ENV_FILE') or
                Path(__file__).resolve().parents[2] / '.env')


def read_config():
    from dotenv import dotenv_values
    path = env_path()
    if not path.is_file():
        return {}, '无服务：未找到 .env'
    try:
        values = dotenv_values(path, encoding='utf-8-sig', interpolate=False)
    except (OSError, UnicodeError):
        return {}, '无服务：.env 无法读取，请使用 UTF-8 编码'
    keys = ('TQSDK_USERNAME', 'TQSDK_PASSWORD')
    if not all(str(values.get(k) or '').strip() for k in keys):
        return {}, '无服务：.env 缺少 TQSDK_USERNAME 或 TQSDK_PASSWORD'
    return {k: values[k] for k in keys}, ''


def child_environment():
    values, error = read_config()
    if error:
        raise ValueError(error)
    env = dict(os.environ, PYTHONUTF8='1', PYTHONIOENCODING='utf-8')
    for key in ('TQSDK_USERNAME', 'TQSDK_PASSWORD'):
        env.pop(key, None)
    env.update(values)
    return env

