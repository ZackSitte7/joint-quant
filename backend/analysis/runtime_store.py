"""Windows 用户数据与安装目录分离；首次迁移只复制缺失文件，原文件保留。"""
import json
import os
import shutil
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent


def user_folder(part):
    new = ROOT.parents[1] / "runtime" / part
    new.mkdir(parents=True, exist_ok=True)
    return new

def write_json(path, value):
    """同目录临时文件原子替换，防止退出/中断留下半个 JSON。"""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    name = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as f:
            name = f.name
            json.dump(value, f, ensure_ascii=False, indent=2, allow_nan=False)
            f.flush()
            os.fsync(f.fileno())
        os.replace(name, path)
    finally:
        if name and os.path.exists(name):
            os.unlink(name)
