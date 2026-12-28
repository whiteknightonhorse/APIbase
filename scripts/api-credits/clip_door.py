#!/usr/bin/env python3
"""FLEET-HANDBOOK-1226 ruling-31: the clip door, lane course-handbook. Stdlib only.

  clip_door.py serve <socket path>      the daemon: HTTP/1.1 on a path socket, for the peer user "client_user" only
  clip_door.py open <slug> [--cap <usd>] | close | status      the window, run as the user of the door

The door hands out no key. A request of the two Messages API paths is passed on with the key of the key file in place of
every sign-in header of the caller, the answer goes back as it comes, and each call of /v1/messages gets one ledger row
with the slug of the open window. No header, body or answer is printed, logged or stored.
The three commands change a file in the ledger directory, so the socket offers no way to open or close a window.
"""
import contextlib
import fcntl
import http.client
import http.server
import json
import math
import os
import pwd
import re
import socket
import socketserver
import stat
import struct
import sys
import threading
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)  # python3 -I does not put the script directory on sys.path
from api_credits import (LEDGER_DIR, api_base, append_ledger, cost, ledger_path, load_config, now,  # noqa: E402
                         read_cycle, read_ledger, totals)
from video_door import Refused, check_key_file, num, price_row, read_key  # noqa: E402

PATHS = ("/v1/messages", "/v1/messages/count_tokens")
MAX_BODY = 32 * 1024 * 1024
CAPS = ("lane cap", "day cap", "clip cap")
HOP = ("connection", "keep-alive", "transfer-encoding", "content-length", "set-cookie", "upgrade", "trailer", "server", "date")
TS = "%Y-%m-%dT%H:%M:%SZ"
SLUG = re.compile(r"[a-z][a-z0-9-]{0,63}")
COND = threading.Condition()  # guards INFLIGHT and PENDING
INFLIGHT = [0]  # billable calls at the API
PENDING = []  # (cycle start, row) that could not be written yet


# --- the window -------------------------------------------------------------------------------------------------------

@contextlib.contextmanager
def window_lock():
    os.makedirs(LEDGER_DIR, exist_ok=True)
    fd = os.open(os.path.join(LEDGER_DIR, "clip-window.lock"), os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def window_file():
    return os.path.join(LEDGER_DIR, "clip-window.json")


def load_window():
    """The window that was opened and not closed, or None. It may be older than its limit: see is_open."""
    try:
        with open(window_file()) as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def save_window(w):
    tmp = window_file() + ".tmp"
    with open(tmp, "w") as f:
        json.dump(w, f)
    os.replace(tmp, window_file())


def is_open(cfg, w):
    if not w:
        return False
    age = now().timestamp() - w["opened"]
    return 0 <= age < cfg["clip_door"]["window_hours"] * 3600


def note(mutate):
    """Change the counters of the window that is open."""
    try:
        with window_lock():
            w = load_window()
            if is_open(load_config(), w):
                mutate(w)
                save_window(w)
    except OSError as e:
        print("clip-door: window not written (%s)" % type(e).__name__, file=sys.stderr, flush=True)


def note_refusal(reason):
    def m(w):
        w["refused"] += 1
        if reason in CAPS:
            w["stopped"] = 1
    note(m)


def note_path(path):
    p = re.sub(r"[^!-~]", "?", path)[:200]

    def m(w):
        if p in w["paths"] or len(w["paths"]) < 50:
            w["paths"][p] = w["paths"].get(p, 0) + 1
    note(m)


def rows_of(start, w):
    return [r for r in read_ledger(start) if r.get("lane") == "course-handbook" and r.get("window") == w["id"]]


def money(v):
    return ("%.6f" % v).rstrip("0").rstrip(".")


def close_lines(w):
    cyc = read_cycle()
    rows = []
    if cyc is not None:
        rows = rows_of(cyc[0], w)
    lines = ["CLIP-SPEND %s %s calls %d refused %d stopped %d"
             % (w["slug"], money(sum(cost(r) for r in rows)), len(rows), w["refused"], w["stopped"])]
    return lines + ["refused-path %s %d" % (p, n) for p, n in sorted(w["paths"].items())]


def cmd_open(argv):
    cfg = load_config()
    lane = cfg["clip_door"]["lane"]
    if len(argv) not in (1, 3) or not SLUG.fullmatch(argv[0]) or (len(argv) == 3 and argv[1] != "--cap"):
        print("usage: clip-door open <slug> [--cap <usd>]", file=sys.stderr)
        return 2
    slug = argv[0]
    cap = cfg["unit_caps"][lane].get(slug, cfg["per_unit_caps"][lane])
    if len(argv) == 3:
        try:
            low = float(argv[2])
        except ValueError:
            low = -1.0
        if not (math.isfinite(low) and 0 < low <= cap):
            print("clip-door: --cap must be above 0 and at most %s for %s" % (money(cap), slug), file=sys.stderr)
            return 2
        cap = low
    with window_lock():
        w = load_window()
        if is_open(cfg, w):
            print("clip-door: a window is open (%s)" % w["slug"], file=sys.stderr)
            return 1
        if w:  # past its limit and never closed: its line is not lost
            print("\n".join(close_lines(w)))
        t = now()
        save_window({"id": "%s-%d-%s" % (slug, int(t.timestamp()), os.urandom(4).hex()), "slug": slug, "cap": cap,
                     "opened": t.timestamp(), "refused": 0, "stopped": 0, "paths": {}})
    print("open %s cap %s" % (slug, money(cap)))
    return 0


def cmd_close():
    with window_lock():
        w = load_window()
        if not w:
            print("closed", file=sys.stderr)
            return 1
        lines = close_lines(w)
        os.remove(window_file())
    print("\n".join(lines))
    return 0


def cmd_status():
    cfg = load_config()
    w = load_window()
    if not is_open(cfg, w):
        print("closed")
        if w:
            print("not yet reported: run clip-door close for %s" % w["slug"])
        return 0
    cyc = read_cycle()
    rows = rows_of(cyc[0], w) if cyc else []
    print("open %s cap %s spent %s calls %d refused %d stopped %d"
          % (w["slug"], money(w["cap"]), money(sum(cost(r) for r in rows)), len(rows), w["refused"], w["stopped"]))
    return 0


# --- guards and metering ----------------------------------------------------------------------------------------------

def body_model(cfg, body):
    """The model of a body that may be passed, else None."""
    if body is None:
        return None
    try:
        o = json.loads(body.decode("utf-8"))
    except (ValueError, RecursionError):
        return None
    m = o.get("model") if isinstance(o, dict) else None
    return m if isinstance(m, str) and m in cfg["clip_door"]["models"] and m in cfg["pricing"] else None


def ledger_ready(start):
    """Writes what is pending, then proves the ledger can be read and appended."""
    try:
        while PENDING:
            append_ledger(*PENDING[0])
            PENDING.pop(0)
        os.makedirs(LEDGER_DIR, exist_ok=True)
        os.close(os.open(ledger_path(start), os.O_RDWR | os.O_APPEND | os.O_CREAT, 0o600))
    except OSError:
        raise Refused("ledger")


def admit(cfg, body, billable):
    """The guards, in order. Returns (window, cycle start, key, model) or raises Refused(reason).

    A cap refuses when it is already reached, so one call may pass it. While calls are at the API each counts as
    call_budget_usd: a further call waits when that would reach a cap, so parallel calls do not pile up past it."""
    dcfg = cfg["clip_door"]
    lane = dcfg["lane"]
    with COND:
        while True:
            w = load_window()
            if not is_open(cfg, w):
                raise Refused("no window")
            key_path = os.path.expanduser(dcfg["key_file"])
            try:
                check_key_file(key_path)
            except Refused:
                raise Refused("key file")
            key = read_key(key_path)
            if key is None:
                raise Refused("key file")
            cyc = read_cycle()
            if cyc is None or not (cyc[0] <= now() < cyc[1]):
                raise Refused("cycle window")
            if any(os.path.lexists(os.path.join(LEDGER_DIR, n)) for n in ("HALT", "HALT-fleet-total")):
                raise Refused("halt")
            model = body_model(cfg, body)
            if model is None:
                raise Refused("model")
            ledger_ready(cyc[0])
            rows = read_ledger(cyc[0])
            today = now().strftime("%Y-%m-%d")
            room = (("lane cap", cfg["lane_caps"][lane] - totals(rows)[0].get(lane, 0.0)),
                    ("day cap", dcfg["daily_cap"] - sum(cost(r) for r in rows if r.get("lane") == lane
                                                        and str(r.get("ts", ""))[:10] == today)),
                    ("clip cap", w["cap"] - sum(cost(r) for r in rows if r.get("lane") == lane
                                                and r.get("window") == w["id"])))
            for reason, left in room:
                if left <= 1e-9:
                    raise Refused(reason)
            if billable:
                if INFLIGHT[0] and INFLIGHT[0] * cfg["call_budget_usd"][lane] >= min(left for _r, left in room):
                    COND.wait(5)
                    continue
                INFLIGHT[0] += 1
            return w, cyc[0], key, model


def usage_fields(u, into):
    """Folds one usage object into the counts, the largest value per field."""
    cc = u.get("cache_creation") if isinstance(u.get("cache_creation"), dict) else {}
    for k, v in (("i", u.get("input_tokens")), ("o", u.get("output_tokens")), ("cr", u.get("cache_read_input_tokens")),
                 ("cw", u.get("cache_creation_input_tokens")), ("w5", cc.get("ephemeral_5m_input_tokens")),
                 ("w1h", cc.get("ephemeral_1h_input_tokens"))):
        into[k] = max(into.get(k, 0), num(v))


class Meter:
    """Reads the usage out of an answer as it passes. A stream is read line by line and is not kept."""

    def __init__(self, stream):
        self.stream = stream
        self.buf = bytearray()
        self.use = {}
        self.seen = set()
        self.msg_id = ""

    def feed(self, data):
        self.buf += data
        if not self.stream:
            if len(self.buf) > MAX_BODY:
                del self.buf[:]
            return
        while True:
            n = self.buf.find(b"\n")
            if n < 0:
                break
            line = bytes(self.buf[:n]).strip()
            del self.buf[:n + 1]
            if line.startswith(b"data:"):
                self.event(line[5:])

    def event(self, raw):
        try:
            o = json.loads(raw.decode("utf-8", "replace"))
        except (ValueError, RecursionError):
            return
        if not isinstance(o, dict):
            return
        kind = o.get("type")
        holder = o.get("message") if kind == "message_start" else o
        if kind in ("message_start", "message_delta") and isinstance(holder, dict) and isinstance(holder.get("usage"), dict):
            self.seen.add(kind)
            usage_fields(holder["usage"], self.use)
            if kind == "message_start":
                self.msg_id = str(holder.get("id") or "")[:100]

    def complete(self):
        """True when the answer named its usage to the end."""
        if self.stream:
            return self.seen == {"message_start", "message_delta"}
        try:
            o = json.loads(bytes(self.buf).decode("utf-8", "replace"))
        except (ValueError, RecursionError):
            return False
        if not isinstance(o, dict) or not isinstance(o.get("usage"), dict):
            return False
        usage_fields(o["usage"], self.use)
        self.msg_id = str(o.get("id") or "")[:100]
        return True


def price(cfg, model, use):
    """USD of one call from the price rows. A cache write of an unnamed kind is priced as the dearer one."""
    p = price_row(cfg, model)[0]
    i, o, cr = use.get("i", 0), use.get("o", 0), use.get("cr", 0)
    w5, w1h = use.get("w5", 0), use.get("w1h", 0)
    cw = max(use.get("cw", 0), w5 + w1h)
    if "long" in p and i + cr + cw > cfg.get("long_prompt_tokens", 100000):
        p = p["long"]
    hour = p["input"] * cfg.get("cache_write_1h_multiplier", 2)
    return (i * p["input"] + o * p["output"] + cr * p["cache_read"] + w5 * p["cache_write"] + w1h * hour
            + (cw - w5 - w1h) * max(hour, p["cache_write"])) / 1e6


def record(cfg, w, start, model, status, meter, request_id):
    """One ledger row of a call that reached the API. status 0: the request went out and no answer came."""
    lane = cfg["clip_door"]["lane"]
    complete = status == 200 and meter is not None and meter.complete()
    use = meter.use if meter is not None and status == 200 else {}
    unmetered = status in (0, 200) and not complete
    c = round(float(cfg["call_budget_usd"][lane]) if unmetered else price(cfg, model, use), 6)
    row = {"ts": now().strftime(TS), "tenant": cfg["clip_door"]["tenant"], "kind": "door", "lane": lane, "unit": w["slug"],
           "window": w["id"], "model": model, "input_tokens": use.get("i", 0), "output_tokens": use.get("o", 0),
           "cache_read": use.get("cr", 0), "cache_write": use.get("cw", 0), "cache_write_1h": use.get("w1h", 0),
           "cost_usd": c, "request_id": request_id or (meter.msg_id if meter else "")}
    if unmetered:
        row["unmetered"] = True
    with COND:
        try:
            append_ledger(start, row)
        except OSError:
            PENDING.append((start, row))  # the next call is refused until this row is written
    print("%s model=%s status=%d cost=%.6f" % (row["ts"], model, status, c), file=sys.stderr, flush=True)


# --- HTTP -------------------------------------------------------------------------------------------------------------

class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 600

    def log_message(self, *args):  # the base class would print request lines
        pass

    def __getattr__(self, name):
        if name.startswith("do_"):
            return self.route  # every method, so that another one is a 404 and not a 501
        raise AttributeError(name)

    def reply(self, status, body, ctype):
        self.send_response(status)
        self.send_header("content-type", ctype)
        self.send_header("content-length", str(len(body)))
        if self.close_connection:
            self.send_header("connection", "close")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def error_json(self, status, kind, message):
        b = json.dumps({"type": "error", "error": {"type": kind, "message": message}}, separators=(",", ":"))
        self.reply(status, b.encode(), "application/json")

    def read_body(self):
        """The body, or None when it is over MAX_BODY or its length is not named; an unread rest ends the connection."""
        length = self.headers.get("content-length")
        if self.headers.get("transfer-encoding") or (length is not None and not length.isdigit()):
            self.close_connection = True
            return None
        left = int(length or 0)
        if left <= MAX_BODY:
            body = self.rfile.read(left)
            if len(body) != left:
                raise ConnectionError("short body")
            return body
        self.close_connection = True
        while left > 0:  # read and dropped, so the caller gets the answer and not a broken pipe
            chunk = self.rfile.read(min(left, 1 << 20))
            if not chunk:
                break
            left -= len(chunk)
        return None

    def route(self):
        path = self.path.split("?", 1)[0]
        cfg = load_config()
        body = self.read_body()
        if self.command == "GET" and path == "/clip-door/window":
            w = load_window()
            text = "open %s\n" % w["slug"] if is_open(cfg, w) else "closed\n"
            return self.reply(200, text.encode(), "text/plain")
        if self.command != "POST" or path not in PATHS:
            note_path(path)
            return self.error_json(404, "not_found_error", "clip-door: not found")
        billable = path == PATHS[0]
        try:
            w, start, key, model = admit(cfg, body, billable)
        except Refused as e:
            if str(e) != "no window":
                note_refusal(str(e))
            return self.error_json(403, "permission_error", "clip-door: %s" % e)
        try:
            self.forward(cfg, w, start, key, model, body, billable)
        finally:
            if billable:
                with COND:
                    INFLIGHT[0] -= 1
                    COND.notify_all()

    def forward(self, cfg, w, start, key, model, body, billable):
        base = urllib.parse.urlparse(api_base(cfg))
        cls = http.client.HTTPSConnection if base.scheme == "https" else http.client.HTTPConnection
        up = cls(base.hostname, base.port, timeout=600)
        meter, status, request_id, sent, recorded = None, 0, "", False, False
        try:
            up.connect()
            up.putrequest("POST", self.path, skip_accept_encoding=True)
            for name, value in self.headers.items():
                low = name.lower()
                # only these of the caller go on: no sign-in header, no cookie, no encoding the meter cannot read
                if low.startswith("anthropic-") or low in ("content-type", "accept", "user-agent"):
                    up.putheader(name, value)
            up.putheader("x-api-key", key)
            up.putheader("content-length", str(len(body)))
            sent = True
            up.endheaders(body)
            resp = up.getresponse()
            status = resp.status
            request_id = str(resp.getheader("request-id") or "")[:100]
            meter = Meter("text/event-stream" in (resp.getheader("content-type") or ""))
            gone = not self.relay_head(resp)
            while True:
                data = resp.read1(65536)
                if not data:
                    break
                meter.feed(data)
                if not gone:  # a caller that left does not end the reading: the call is billed and must be metered
                    try:
                        self.wfile.write(b"%x\r\n%s\r\n" % (len(data), data))
                    except OSError:
                        gone = True
            if resp.length:  # read1 ends quietly on a short body
                raise ConnectionError("short answer")
            if billable:  # written before the caller sees the end, so a close right after counts the call
                record(cfg, w, start, model, status, meter, request_id)
                recorded = True
            if not gone:
                self.wfile.write(b"0\r\n\r\n")
            if gone:
                self.close_connection = True
        except Exception as e:  # the type only: a message could carry a header value
            print("clip-door: upstream failed (%s)" % type(e).__name__, file=sys.stderr, flush=True)
            self.close_connection = True
            if not status:
                try:
                    self.error_json(502, "api_error", "clip-door: upstream")
                except OSError:
                    pass
        finally:
            up.close()
            if billable and sent and not recorded:
                record(cfg, w, start, model, status, meter, request_id)

    def relay_head(self, resp):
        """False when the caller is gone."""
        try:
            self.send_response_only(resp.status)
            for name, value in resp.getheaders():
                if name.lower() not in HOP:
                    self.send_header(name, value)
            self.send_header("transfer-encoding", "chunked")  # the end goes out after the row, whatever the host sent
            self.end_headers()
            return True
        except OSError:
            return False


class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True

    def verify_request(self, request, client_address):
        """Another peer than client_user is closed with no answer and nothing of it is read."""
        try:
            uid = struct.unpack("3i", request.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")))[1]
            return uid == pwd.getpwnam(load_config()["clip_door"]["client_user"]).pw_uid
        except (OSError, KeyError, ValueError):
            return False

    def handle_error(self, request, client_address):  # the base class would print a traceback
        print("clip-door: internal error (%s)" % sys.exc_info()[0].__name__, file=sys.stderr, flush=True)


def serve(path):
    """The directory of the socket is ours, so no other user can put a socket under this name."""
    d = os.path.dirname(os.path.abspath(path))
    try:
        os.makedirs(d, exist_ok=True)
        st = os.lstat(d)
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid():
            print("clip-door: the socket directory is not owned by this user", file=sys.stderr)
            return 1
        os.chmod(d, 0o755)
        if os.path.lexists(path) and stat.S_ISSOCK(os.lstat(path).st_mode):
            os.remove(path)
        s = Server(path, Handler)
        os.chmod(path, 0o666)  # the peer check is the guard
    except OSError as e:
        print("clip-door: cannot listen (%s)" % type(e).__name__, file=sys.stderr)
        return 1
    print("%s clip-door listening" % now().strftime(TS), file=sys.stderr, flush=True)
    s.serve_forever()


def main():
    a = sys.argv[1:]
    if a[:1] == ["serve"] and len(a) == 2:
        return serve(a[1])
    if a[:1] == ["open"]:
        return cmd_open(a[1:])
    if a == ["close"]:
        return cmd_close()
    if a == ["status"]:
        return cmd_status()
    print("usage: clip-door serve <socket path> | open <slug> [--cap <usd>] | close | status", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main())
