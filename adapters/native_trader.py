"""Process adapter for the native CTP Trader bridge. Credentials travel via stdin."""
from queue import Empty, Queue
import re
import subprocess
from threading import Event, Lock, Thread
from time import perf_counter as monotonic

from simnow import LOCAL, order_flags


class QueryBusy(RuntimeError):
    """The bridge declined a read-only request before transmission."""


class NativeTrader:
    def __init__(self, config, *, timed_events=False):
        self.config = config
        self.request = 10
        self.order_ref = 0
        self.order_events = Queue()
        self.report_ready = Event()
        self.responses = Queue()
        self.commands = Lock()
        self.submissions = Queue()
        self.pending_limits = {}
        self.pending_lock = Lock()
        self.process = None
        self.timed_events = timed_events
        self.request_times = {}

    def _event(self, *values):
        self.order_events.put((*values, monotonic()) if self.timed_events else values)
        self.report_ready.set()

    @property
    def online(self):
        return self.process is not None and self.process.poll() is None

    def _read(self):
        for line in self.process.stdout:
            fields = line.split()
            if not fields:
                continue
            tag, *args = fields
            if tag == "TRACE":
                if self.timed_events:
                    op, ref, start, end = args
                    self.request_times[op, ref] = (float(start), float(end))
                    if len(self.request_times) > 2048:
                        self.request_times.pop(next(iter(self.request_times)))
            elif tag == "ORDER":
                ref, status, traded, remaining, *stamp = args
                if stamp and self.timed_events:
                    self._event("order", ref, status, int(traded), int(remaining), "", float(stamp[0]))
                else:
                    self._event("order", ref, status, int(traded), int(remaining), "")
            elif tag == "TRADE":
                ref, trade, price, quantity, day, stamp = args
                self._event("trade", ref, trade, float(price), int(quantity), day, stamp)
            elif tag == "REJECT":
                self._event("rejected", args[0], int(args[1]))
            elif self.timed_events and tag == "LOCAL":
                with self.pending_lock:
                    waiter = self.pending_limits.pop(args[0], None)
                if waiter is not None:
                    waiter.put(int(args[1]))
                else:
                    self.submissions.put((tag, args))
            else:
                if self.timed_events and tag == "ERR":
                    self._fail_limits()
                    self.submissions.put((tag, args))
                self.responses.put((tag, args))
        self._fail_limits()
        self.responses.put(("OFFLINE", []))
        self.submissions.put(("OFFLINE", []))

    def _fail_limits(self):
        with self.pending_lock:
            for waiter in self.pending_limits.values():
                waiter.put(None)
            self.pending_limits.clear()

    def _write(self, line):
        if not self.online:
            raise RuntimeError("Native CTP bridge offline")
        try:
            self.process.stdin.write(line + "\n")
            self.process.stdin.flush()
        except OSError as error:
            raise RuntimeError("Native CTP bridge lost its connection") from error

    def _wait(self, predicate, timeout=12, *, submission=False):
        end = monotonic() + timeout
        rows = []
        while True:
            try:
                source = self.submissions if submission and self.timed_events else self.responses
                tag, args = source.get(timeout=max(0, end - monotonic()))
            except Empty:
                raise TimeoutError("Native CTP response timed out") from None
            if tag in {"ERR", "OFFLINE"}:
                raise RuntimeError("Native CTP error " + " ".join(args))
            if predicate(tag, args):
                return args, rows
            rows.append((tag, args))
            if monotonic() >= end:
                raise TimeoutError("Native CTP response timed out")

    def login(self, password):
        user = self.config["user"]
        if not re.fullmatch(r"[0-9]{1,12}", user) or not re.fullmatch(r"[^\s]{1,40}", password):
            raise ValueError("Account or password has an unsupported format")
        defaults = {"front": "tcp://182.254.243.31:30003", "broker": "9999",
                    "app_id": "simnow_client_test", "auth_code": "0000000000000000"}
        if any(self.config.get(key) != value for key, value in defaults.items()):
            raise ValueError("Native bridge is configured only for the verified SimNow front")
        binary = LOCAL / "bridge.exe"
        staged = LOCAL / "bridge.cost.exe"
        if staged.exists() and (not binary.exists() or staged.stat().st_mtime_ns > binary.stat().st_mtime_ns):
            binary = staged
        fast = LOCAL / "bridge.fast.exe"
        if fast.exists() and (not binary.exists() or fast.stat().st_mtime_ns > binary.stat().st_mtime_ns):
            binary = fast
        if binary.is_file() and defaults["front"].encode("ascii") not in binary.read_bytes():
            raise RuntimeError("SimNow bridge front does not match configuration")
        if not binary.is_file():
            raise RuntimeError("Build the Windows CTP bridge before starting SimNow")
        self.process = subprocess.Popen([str(binary)], cwd=LOCAL, stdin=subprocess.PIPE,
                                        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                        text=True, encoding="ascii", errors="replace")
        Thread(target=self._read, daemon=True).start()
        try:
            self._write(f"{user} {password}")
            args, _ = self._wait(lambda tag, _: tag == "LOGIN")
            self.order_ref, self.front_id, self.session_id = map(int, args[1:4])
        except Exception:
            self.close()
            raise

    def _command(self, op, args="", *, waiter=None):
        with self.commands:
            self.request += 1
            number = str(self.request)
            if waiter is not None:
                with self.pending_lock:
                    self.pending_limits[number] = waiter
            try:
                self._write(f"{op} {number} {args}".rstrip())
            except Exception:
                with self.pending_lock:
                    self.pending_limits.pop(number, None)
                raise
            return number

    def query(self, label, _):
        number = self._command({"funds": "A", "positions": "P", "orders": "O", "trades": "F"}[label])
        reply, rows = self._wait(lambda tag, args: tag in {"DONE", "BUSY"} and args[:1] == [number])
        if len(reply) > 1:
            raise QueryBusy(reply[1])
        if label == "funds":
            return [dict(zip(("balance", "available", "margin", "profit", "close_profit",
                              "frozen_margin", "frozen_commission"), map(float, args[:7])))
                    for tag, args in rows if tag == "A"]
        if label == "positions":
            return [dict(symbol=a[0], exchange=a[1], direction=a[2], hedge=a[3],
                         position=int(a[4]), today=int(a[5]), frozen=int(a[6]), bucket=a[7],
                         open_cost=float(a[8]) if len(a)>8 else None)
                    for tag, a in rows if tag == "POS"]
        return [args for tag, args in rows if tag == {"orders": "O", "trades": "F"}[label]]

    def confirm_settlement(self):
        number = self._command("C")
        self._wait(lambda tag, args: tag == "DONE" and args == [number])

    def _market(self, instrument, exchange):
        if not re.fullmatch(r"[A-Za-z0-9-]{1,80}(?:\.\d+)?", instrument) or not re.fullmatch(r"[A-Z]{2,9}", exchange):
            raise ValueError("Invalid CTP instrument or exchange")
        self._command("M", f"{instrument} {exchange}")

    def place_strategy_market(self, instrument, exchange, action, bucket=None):
        direction, offset = order_flags(action, exchange, bucket)
        self._market(instrument, exchange)
        self.order_ref += 1
        ref = str(self.order_ref)
        number = self._command("Y", f"{ref} {direction} {offset} 1")
        try:
            args, _ = self._wait(lambda tag, args: tag == "LOCAL" and args[0] == number, submission=True)
        except TimeoutError as error:
            raise RuntimeError("Native CTP submission status unknown") from error
        if int(args[1]):
            raise RuntimeError(f"CTP rejected locally ({args[1]})")
        return ref, number

    def quote(self, instrument, exchange):
        self._market(instrument, exchange)
        number = self._command("Q")
        reply, rows = self._wait(lambda tag, args: tag in {"DONE", "LOCAL"} and args[0] == number)
        if len(reply) > 1:
            raise RuntimeError(f"Quote request rejected locally ({reply[1]})")
        for tag, fields in rows:
            if tag == "QUOTE" and fields[:2] == [instrument, exchange]:
                _, _, last, bid, ask, bids, asks, stamp = fields
                return dict(last=float(last), bid=float(bid), ask=float(ask),
                            bids=int(bids), asks=int(asks), stamp=stamp)
        raise RuntimeError("SimNow returned no quote for the exact contract")

    def place_ioc_limit(self, instrument, exchange, action, price, bucket=None):
        return self.place_limit(instrument, exchange, action, price, 1, bucket=bucket, ioc=True)

    def place_limit(self, instrument, exchange, action, price, quantity, *, bucket=None, ioc=False):
        ref, ticket = self.begin_limit(instrument, exchange, action, price, quantity, bucket=bucket, ioc=ioc)
        rc = self.finish_limit(ticket)
        if rc:
            raise RuntimeError(f"CTP rejected locally ({rc})")
        return ref

    def begin_limit(self, instrument, exchange, action, price, quantity, *, bucket=None, ioc=False):
        from math import isfinite
        if not isfinite(price) or price <= 0:
            raise ValueError("Invalid limit price")
        if type(quantity) is not int or quantity not in {1, 2}:
            raise ValueError("Expected 1 or 2 lots")
        direction, offset = order_flags(action, exchange, bucket)
        self._market(instrument, exchange)
        self.order_ref += 1
        ref = str(self.order_ref)
        duration = "I" if ioc else "G"
        waiter = Queue() if self.timed_events else None
        number = self._command("B", f"{ref} {direction} {offset} {price:.10g} {duration} {quantity}", waiter=waiter)
        return ref, (number, waiter)

    def finish_limit(self, ticket):
        number, waiter = ticket
        if waiter is None:
            args, _ = self._wait(lambda tag, args: tag == "LOCAL" and args[0] == number, submission=True)
            return int(args[1])
        try:
            rc = waiter.get(timeout=12)
        except Empty:
            with self.pending_lock:
                self.pending_limits.pop(number, None)
            raise TimeoutError("Native submission status unknown") from None
        if rc is None:
            raise RuntimeError("Native bridge unavailable")
        return rc

    def cancel(self, instrument, exchange, front_id, session_id, ref):
        self._market(instrument, exchange)
        return self._command("X", f"{int(front_id)} {int(session_id)} {int(ref)}")

    def close(self):
        if self.online:
            self.process.stdin.close()
            try:
                self.process.wait(timeout=4)
            except subprocess.TimeoutExpired:
                self.process.terminate()
                self.process.wait()
