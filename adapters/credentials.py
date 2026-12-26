"""Local, per-Windows-user SimNow credential. No command-line secrets."""
import ctypes as c
import json
from pathlib import Path

LOCAL = Path(__file__).resolve().parent.parent / "backend" / ".local"


class Blob(c.Structure):
    _fields_ = [("size", c.c_uint32), ("data", c.c_void_p)]


def transform(data, user, encrypt):
    source = c.create_string_buffer(data)
    context = c.create_string_buffer(("Quant.SimNow." + user).encode())
    result = Blob()
    crypt = c.windll.crypt32
    fn = crypt.CryptProtectData if encrypt else crypt.CryptUnprotectData
    try:
        if not fn(c.byref(Blob(len(data), c.addressof(source))), None,
                  c.byref(Blob(len(context), c.addressof(context))),
                  None, None, 1, c.byref(result)):
            raise c.WinError()
        return c.string_at(result.data, result.size)
    finally:
        c.memset(source, 0, len(source))
        if result.data:
            c.memset(result.data, 0, result.size)
            c.windll.kernel32.LocalFree(c.c_void_p(result.data))


def prompt():
    import tkinter as tk
    from tkinter import ttk
    root = tk.Tk()
    root.title("Quant | SimNow")
    root.attributes("-topmost", True)
    root.resizable(False, False)
    box = ttk.Frame(root, padding=16)
    box.pack()
    status = tk.StringVar(value="仅首次设置 · Windows 加密保存，下次自动登录")
    ttk.Label(box, textvariable=status).pack(anchor="w")
    entry = ttk.Entry(box, show="*", font=("Consolas", 16), exportselection=False)
    entry.pack(fill="x", pady=10)
    result = None

    def save(event=None):
        nonlocal result
        value = entry.get()
        if not value.isascii() or not value.isprintable() or " " in value or not 1 <= len(value) <= 40:
            status.set("请输入 1–40 个英文字符、数字或符号，不含空格")
            return
        result = value
        root.destroy()

    def paste():
        try:
            value = root.clipboard_get().rstrip("\r\n")
        except tk.TclError:
            status.set("剪贴板没有可用文本，请复制密码或点击下方按键")
            return
        entry.delete(0, "end")
        entry.insert(0, value)
        save()

    keys = ttk.Frame(box)
    keys.pack()
    def keyboard(upper=False):
        for child in keys.winfo_children():
            child.destroy()
        for i, line in enumerate(("1234567890", "qwertyuiop", "asdfghjkl", "zxcvbnm", "!@#$%^&*()")):
            for j, char in enumerate(line.upper() if upper else line):
                ttk.Button(keys, text=char, width=4,
                           command=lambda k=char: entry.insert("end", k)).grid(row=i, column=j, pady=2)
        ttk.Button(keys, text="小写" if upper else "大写", command=lambda: keyboard(not upper)).grid(row=3, column=7, columnspan=3)
    keyboard()
    actions = ttk.Frame(box)
    actions.pack(fill="x", pady=(12, 0))
    ttk.Button(actions, text="退格", command=lambda: entry.delete(max(0,len(entry.get())-1),"end")).pack(side="left")
    ttk.Button(actions, text="清空", command=lambda: entry.delete(0,"end")).pack(side="left")
    ttk.Button(actions, text="保存", command=save).pack(side="right")
    ttk.Button(actions, text="粘贴并保存", command=paste).pack(side="right", padx=6)
    root.bind("<Return>", save)
    root.bind("<Escape>", lambda e: root.destroy())
    root.eval("tk::PlaceWindow . center")
    root.after(150, entry.focus_force)
    root.mainloop()
    return result


def save_password(config, password):
    if (not password.isascii() or not password.isprintable()
            or " " in password or not 1 <= len(password) <= 40):
        raise SystemExit("Invalid SimNow credential format")
    import tempfile
    path = LOCAL / "simnow.dpapi"
    encrypted = transform(password.encode(), config["user"], True)
    with tempfile.NamedTemporaryFile(dir=LOCAL, delete=False) as stream:
        stream.write(encrypted)
    temp = Path(stream.name)
    try:
        if transform(temp.read_bytes(), config["user"], False) != password.encode():
            raise RuntimeError("Windows credential verification failed")
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)


def password_for(config, reset=False):
    path = LOCAL / "simnow.dpapi"
    user = config["user"]
    if reset or not path.exists():
        password = prompt()
        if not password:
            raise SystemExit("SimNow login canceled")
        save_password(config, password)
    return transform(path.read_bytes(), user, False).decode()


if __name__ == "__main__":
    import argparse
    import sys
    parser = argparse.ArgumentParser()
    parser.add_argument("--stdin", action="store_true", help="Read one password from a pipe")
    args = parser.parse_args()
    config = json.loads((LOCAL / "simnow.json").read_text(encoding="utf-8-sig"))
    if args.stdin:
        if sys.stdin is None or sys.stdin.isatty():
            raise SystemExit("A redirected input stream is required")
        raw = sys.stdin.buffer.read(44).rstrip(b"\r\n")
        if not raw.isascii():
            raise SystemExit("Invalid SimNow credential format")
        save_password(config, raw.decode("ascii"))
    else:
        password_for(config, reset=True)
