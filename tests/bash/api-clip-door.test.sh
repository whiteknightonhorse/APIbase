#!/usr/bin/env bash
# FLEET-HANDBOOK-1226 ruling-31: acceptance tests of the clip door (clip_door.py). A fake Messages API host on loopback, a
# fixture key file, a temp ledger, a temp config and API_CREDITS_NOW; no real network call, no model call, no real key.
# CD_DIR selects the copy under test (mutation proofs).
set -u
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
D="${CD_DIR:-$ROOT/scripts/api-credits}"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
python3 -I - "$ROOT" "$D" "$T" <<'PYEOF'
import http.client, http.server, json, os, pwd, socket, subprocess, sys, threading, time

ROOT, D, T = sys.argv[1:4]
KEY = "fixture-credential-value-0123456789abcdef"
MARK = "QQQ-body-marker"
NOW = "2026-11-20T12:00:00Z"
NOW_TS = 1795176000
LD, KEYS = os.path.join(T, "ledger"), os.path.join(T, "keys")
LED, CFG = os.path.join(LD, "2026-11-08.jsonl"), os.path.join(T, "cfg.json")
KEYFILE, SOCK = os.path.join(KEYS, "anthropic.key"), os.path.join(T, "s", "door.sock")
ME = pwd.getpwuid(os.getuid()).pw_name
OTHER = next(u.pw_name for u in pwd.getpwall() if u.pw_uid != os.getuid() and u.pw_name in ("nobody", "root", "daemon"))
FAIL = []
OUTPUT = []  # everything the door and its commands printed

def check(cond, name, detail=""):
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else " (%s)" % (detail,)), flush=True)
    if not cond:
        FAIL.append(name)

os.makedirs(LD); os.makedirs(KEYS)
with open(KEYFILE, "w") as f:
    f.write("ANTHROPIC_API%s=%s\n" % ("_KEY", KEY))
os.chmod(KEYFILE, 0o600)
with open(os.path.join(LD, "cycle.json"), "w") as f:
    f.write('{"start":"2026-11-08","end":"2026-12-06"}')
with open(os.path.join(ROOT, "config", "api-credits.json")) as f:
    BASE = json.load(f)
BASE["clip_door"].update(key_file=KEYFILE, client_user=ME)

def setcfg(**clip):
    c = json.loads(json.dumps(BASE))
    c["clip_door"].update(clip)
    with open(CFG + ".tmp", "w") as f:
        json.dump(c, f)
    os.replace(CFG + ".tmp", CFG)
setcfg()

# --- the fake host ----------------------------------------------------------------------------------------------------
SEEN = []
MODE = {"m": "plain"}
RELEASE = threading.Event()
USAGE = {"input_tokens": 100000, "output_tokens": 50000, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0}
PLAIN = json.dumps({"id": "msg_p", "type": "message", "content": [{"type": "text", "text": "pong"}], "usage": USAGE}).encode()

def ev(o):
    return b"event: %s\ndata: %s\n\n" % (o["type"].encode(), json.dumps(o).encode())
START = ev({"type": "message_start", "message": {"id": "msg_s", "usage": {
    "input_tokens": 1000, "output_tokens": 1, "cache_read_input_tokens": 2000, "cache_creation_input_tokens": 3000,
    "cache_creation": {"ephemeral_5m_input_tokens": 1000, "ephemeral_1h_input_tokens": 1500}}}})
DELTA = ev({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "pong"}})
END = ev({"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 500}}) + ev({"type": "message_stop"})

class Fake(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a): pass
    def do_POST(self):
        body = self.rfile.read(int(self.headers["content-length"]))
        SEEN.append({"path": self.path, "headers": [(k.lower(), v) for k, v in self.headers.items()], "body": body})
        mode = MODE["m"]
        if mode in ("plain", "nousage", "400", "wait"):
            if mode == "wait":
                RELEASE.wait(10)
            out = PLAIN
            if mode == "nousage":
                out = b'{"id":"msg_n","type":"message","content":[]}'
            if mode == "400":
                out = b'{"type":"error","error":{"type":"invalid_request_error","message":"x"}}'
            if "count_tokens" in self.path:
                out = b'{"input_tokens":7}'
            self.send_response(400 if mode == "400" else 200)
            self.send_header("content-type", "application/json")
            self.send_header("request-id", "req_fake")
            self.send_header("content-length", str(len(out)))
            self.end_headers()
            self.wfile.write(out)
            return
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.send_header("transfer-encoding", "chunked")
        self.end_headers()
        def chunk(b):
            self.wfile.write(b"%x\r\n%s\r\n" % (len(b), b)); self.wfile.flush()
        chunk(START)
        if mode == "stream-held":
            RELEASE.wait(10)
        chunk(DELTA)
        if mode != "stream-nousage":
            chunk(END)
        self.wfile.write(b"0\r\n\r\n")

fake = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Fake)
threading.Thread(target=fake.serve_forever, daemon=True).start()

ENV = dict(os.environ, API_CREDITS_CONFIG=CFG, API_LEDGER_DIR=LD, API_CREDITS_NOW=NOW, HOME=os.path.join(T, "home", "apibase"),
           API_BATCH_BASE_URL="http://127.0.0.1:%d" % fake.server_address[1])
door_log = open(os.path.join(T, "door.log"), "w+")
daemon = subprocess.Popen([os.path.join(D, "clip-door"), "serve", SOCK], env=ENV, stdout=door_log, stderr=door_log)
for _ in range(100):
    if os.path.exists(SOCK):
        try:
            s = socket.socket(socket.AF_UNIX); s.connect(SOCK); s.close(); break
        except OSError:
            pass
    time.sleep(0.05)

def door(*a):
    p = subprocess.run([os.path.join(D, "clip-door")] + list(a), env=ENV, capture_output=True, text=True, timeout=30)
    OUTPUT.append(p.stdout + p.stderr)
    return p.returncode, p.stdout, p.stderr

class Conn(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(20)
        self.sock.connect(SOCK)

def send(path="/v1/messages", method="POST", model="claude-sonnet-5-6", body=None, headers=None):
    if body is None and method == "POST":
        body = json.dumps({"model": model, "messages": [{"role": "user", "content": MARK}]}).encode()
    c = Conn("door")
    c.request(method, path, body=body, headers=dict({"content-type": "application/json"}, **(headers or {})))
    r = c.getresponse()
    out = r.status, r.read()
    c.close()
    OUTPUT.append(out[1].decode("utf-8", "replace"))
    return out

def rows():
    try:
        with open(LED) as f:
            return [json.loads(l) for l in f]
    except OSError:
        return []

def seed(usd, lane="course-handbook", ts="2026-11-10T00:00:00Z", window=None):
    r = {"ts": ts, "lane": lane, "cost_usd": usd}
    if window:
        r["window"] = window
    with open(LED, "a") as f:
        f.write(json.dumps(r) + "\n")

def window():
    with open(os.path.join(LD, "clip-window.json")) as f:
        return json.load(f)

def reset():
    for n in os.listdir(LD):
        if n != "cycle.json":
            os.remove(os.path.join(LD, n))
    del SEEN[:]
    MODE["m"] = "plain"
    RELEASE.clear()
    setcfg()
    os.chmod(KEYFILE, 0o600)

def message(body):
    try:
        return json.loads(body)["error"]["message"]
    except (ValueError, KeyError, TypeError):
        return None

def refused(name, reason, **kw):
    n, r = len(SEEN), len(rows())
    st, body = send(**kw)
    shape = json.dumps({"type": "error", "error": {"type": "permission_error", "message": "clip-door: " + reason}}, separators=(",", ":")).encode()
    check(st == 403 and body == shape and len(SEEN) == n and len(rows()) == r, "%s: 403 'clip-door: %s', no call upstream" % (name, reason),
          "status=%s body=%s calls=%d" % (st, body[:200], len(SEEN) - n))

try:
    # --- the window road --------------------------------------------------------------------------------------------
    check(send("/clip-door/window", "GET") == (200, b"closed\n"), "window: closed before open")
    refused("no window", "no window")
    check(door("status")[:2] == (0, "closed\n"), "status: closed")
    check(door("open", "probe")[:2] == (0, "open probe cap 1\n"), "open probe: cap 1 from unit_caps")
    check(send("/clip-door/window", "GET") == (200, b"open probe\n") and not SEEN and not rows(), "window: open probe, no call, no row")
    check(door("open", "other")[0] == 1, "one window at a time")
    rc, out, _ = door("close")
    check((rc, out) == (0, "CLIP-SPEND probe 0 calls 0 refused 0 stopped 0\n"), "close line of an unused window", out)
    check(door("close")[0] == 1, "close with no window: rc 1")
    for bad in (["Bad"], ["a_b"], ["9x"], ["proof", "--cap", "2"], ["proof", "--cap", "0"], ["proof", "--cap", "nan"], ["x", "--lane", "y"]):
        check(door("open", *bad)[0] == 2 and door("status")[1] == "closed\n", "open refused: %s" % " ".join(bad))
    for slug, cap in (("idea", "12"), ("idea-research", "12"), ("hand-spec", "12"), ("proof", "1"), ("morning", "4")):
        check(door("open", slug)[1] == "open %s cap %s\n" % (slug, cap), "cap of %s is %s" % (slug, cap))
        door("close")
    check(door("open", "idea", "--cap", "3")[1] == "open idea cap 3\n", "--cap lowers")
    door("close")

    # --- a plain and a streamed answer ------------------------------------------------------------------------------
    reset(); door("open", "morning")
    sent = json.dumps({"model": "claude-sonnet-5-6", "messages": [{"role": "user", "content": MARK}]}, indent=1).encode()
    st, body = send("/v1/messages?beta=true", body=sent, headers={
        "Authorization": "Bearer hb-door", "X-Api-Key": "hb-door", "Cookie": "a=b", "Proxy-Authorization": "Basic eA==",
        "anthropic-version": "2023-06-01", "anthropic-beta": "b1,b2", "Accept-Encoding": "gzip"})
    check((st, body) == (200, PLAIN), "plain answer passes byte for byte", (st, body[:80]))
    h = SEEN[-1]["headers"]
    signin = [(k, v) for k, v in h if k in ("authorization", "x-api-key", "cookie", "proxy-authorization")]
    check(signin == [("x-api-key", KEY)] and "hb-door" not in str(h), "the fake key is the only sign-in header upstream", signin and [k for k, _ in signin])
    check(("anthropic-version", "2023-06-01") in h and ("anthropic-beta", "b1,b2") in h and ("content-type", "application/json") in h
          and not any(k == "accept-encoding" for k, _ in h), "anthropic- headers and content type unchanged, no accept-encoding")
    check(SEEN[-1]["body"] == sent and SEEN[-1]["path"] == "/v1/messages?beta=true", "body and query unchanged")
    r = rows()
    # sonnet: 100000 x $2 + 50000 x $10 per MTok = 0.7
    check(len(r) == 1 and r[0]["cost_usd"] == 0.7 and r[0]["unit"] == "morning" and r[0]["lane"] == "course-handbook"
          and r[0]["tenant"] == "course" and r[0]["model"] == "claude-sonnet-5-6" and r[0]["input_tokens"] == 100000
          and r[0]["output_tokens"] == 50000 and r[0]["request_id"] == "req_fake" and "unmetered" not in r[0], "one row: unit, model, tokens, cost 0.7", r)
    MODE["m"] = "stream"
    st, body = send()
    check((st, body) == (200, START + DELTA + END), "streamed answer passes byte for byte", (st, len(body)))
    r = rows()
    # 1000x2 + 500x10 + 2000x0.1 + 1000x2.5 (5m) + 1500x4 (1h) + 500x4 (kind not named: the dearer) = 17700 / 1e6
    check(len(r) == 2 and r[1]["cost_usd"] == 0.0177 and r[1]["cache_write"] == 3000 and r[1]["cache_write_1h"] == 1500
          and r[1]["cache_read"] == 2000 and r[1]["output_tokens"] == 500 and r[1]["unit"] == "morning", "stream row and cost 0.0177", r[1:])

    # piece by piece: the first piece arrives while the host still holds the rest
    MODE["m"] = "stream-held"
    c = Conn("door"); c.request("POST", "/v1/messages", body=b'{"model":"claude-haiku-5-5"}')
    resp = c.getresponse()
    t0 = time.time()
    first = resp.read(len(START))
    early = time.time() - t0 < 5 and not RELEASE.is_set()
    RELEASE.set()
    rest = resp.read(); c.close()
    check(early and first + rest == START + DELTA + END, "a stream is passed piece by piece and not held whole")

    n = len(rows())
    MODE["m"] = "plain"
    st, body = send("/v1/messages/count_tokens?x=1")
    check((st, body) == (200, b'{"input_tokens":7}') and SEEN[-1]["path"] == "/v1/messages/count_tokens?x=1" and len(rows()) == n,
          "count_tokens passes and writes no row", (st, body))
    MODE["m"] = "400"
    st, _ = send()
    check(st == 400 and rows()[-1]["cost_usd"] == 0 and "unmetered" not in rows()[-1], "a 400 passes, its row costs 0", (st, rows()[-1]))
    MODE["m"] = "stream-nousage"
    send()
    check(rows()[-1].get("unmetered") is True and rows()[-1]["cost_usd"] == 2, "a stream without usage: a row at the call budget, unmetered", rows()[-1])
    MODE["m"] = "nousage"
    send()
    check(rows()[-1].get("unmetered") is True and rows()[-1]["cost_usd"] == 2, "a plain 200 without usage: a row at the call budget", rows()[-1])

    # --- guards -------------------------------------------------------------------------------------------------------
    reset(); door("open", "morning")
    os.chmod(KEYFILE, 0o644); refused("key file mode 0644", "key file"); os.chmod(KEYFILE, 0o600)
    os.rename(KEYFILE, KEYFILE + ".x"); refused("key file missing", "key file"); os.rename(KEYFILE + ".x", KEYFILE)
    os.rename(os.path.join(LD, "cycle.json"), os.path.join(T, "cycle.keep")); refused("no cycle file", "cycle window")
    os.rename(os.path.join(T, "cycle.keep"), os.path.join(LD, "cycle.json"))
    for name in ("HALT", "HALT-fleet-total"):
        open(os.path.join(LD, name), "w").close(); refused(name, "halt"); os.remove(os.path.join(LD, name))
    open(os.path.join(LD, "HALT-overflow"), "w").close()
    check(send()[0] == 200, "HALT-overflow does not stop the lane"); os.remove(os.path.join(LD, "HALT-overflow"))
    refused("a model with no price row", "model", model="claude-opus-9-9")
    refused("a model that is priced but not of the lane", "model", model="claude-opus-5-5")
    refused("a body that is a list", "model", body=b'["model"]')
    refused("a body that is no JSON", "model", body=b'{"model":')
    refused("a body over 32 MB", "model", body=b'{"model":"claude-sonnet-5-6","p":"' + b"a" * (32 * 1024 * 1024) + b'"}')
    refused("count_tokens with no price row", "model", path="/v1/messages/count_tokens", model="nope")
    if os.path.exists(LED):
        os.remove(LED)
    os.mkdir(LED); refused("a ledger that cannot be written", "ledger"); os.rmdir(LED)

    # order: an earlier guard answers first
    open(os.path.join(LD, "HALT"), "w").close(); refused("HALT before model", "halt", model="nope"); os.remove(os.path.join(LD, "HALT"))

    reset(); door("open", "morning"); seed(60)
    refused("ledger at the lane cap", "lane cap")
    check(door("close")[1] == "CLIP-SPEND morning 0 calls 0 refused 1 stopped 1\n", "stopped 1 after the lane cap", OUTPUT[-1])
    reset(); door("open", "morning"); seed(20, ts="2026-11-20T01:00:00Z")
    refused("ledger at the day cap", "day cap")
    check(door("close")[1].endswith("refused 1 stopped 1\n"), "stopped 1 after the day cap")
    reset(); door("open", "morning"); seed(20, ts="2026-11-19T23:00:00Z")
    check(send()[0] == 200, "yesterday's spend does not count for the day cap")
    reset(); door("open", "morning"); seed(4, window=window()["id"])
    refused("ledger at the clip cap", "clip cap")
    check(door("close")[1] == "CLIP-SPEND morning 4 calls 1 refused 1 stopped 1\n", "stopped 1 on the close line after the clip cap", OUTPUT[-1])
    reset(); door("open", "proof")
    MODE["m"] = "nousage"
    check(send()[0] == 200, "a call under the clip cap passes: it may pass the cap by itself")
    refused("the next call", "clip cap")
    check(door("close")[1] == "CLIP-SPEND proof 2 calls 1 refused 1 stopped 1\n", "close line after a passed cap", OUTPUT[-1])

    # two calls at once: the second waits for the first and is judged on its row
    reset(); door("open", "proof"); MODE["m"] = "wait"
    got = []
    ts = [threading.Thread(target=lambda: got.append(send(body=b'{"model":"claude-fable-5-2"}'))) for _ in range(2)]
    ts[0].start(); time.sleep(0.3); ts[1].start(); time.sleep(0.7)
    held = len(SEEN) == 1
    RELEASE.set()
    for t in ts:
        t.join(20)
    check(held and len(SEEN) == 1 and sorted(s for s, _ in got) == [200, 403] and len(rows()) == 1,
          "parallel calls do not pile up past the clip cap", (held, len(SEEN), [s for s, _ in got]))

    # --- other paths --------------------------------------------------------------------------------------------------
    reset(); door("open", "morning")
    check(send("/v1/models?limit=1", "GET")[0] == 404 and send("/v1/models", "GET")[0] == 404 and send("/v1/complete")[0] == 404
          and send("/v1/messages", "GET")[0] == 404 and send("/v1/messages", "DELETE")[0] == 404 and send("/v1/messages/batches")[0] == 404
          and not SEEN and not rows(), "another path or method: 404, no call upstream")
    rc, out, _ = door("close")
    check(out.splitlines() == ["CLIP-SPEND morning 0 calls 0 refused 0 stopped 0", "refused-path /v1/complete 1",
          "refused-path /v1/messages 2", "refused-path /v1/messages/batches 1", "refused-path /v1/models 2"], "counted paths stand on the close line, without query", out)

    # --- peer, age, alerts ----------------------------------------------------------------------------------------------
    reset(); door("open", "morning")
    setcfg(client_user=OTHER)
    c = Conn("door"); got = b""
    try:
        c.connect()
        c.sock.sendall(b"GET /clip-door/window HTTP/1.1\r\nhost: x\r\n\r\n")
        got = c.sock.recv(100)
    except OSError:
        pass
    check(got == b"" and not SEEN, "a peer that is not the client user is closed with no answer", got)
    setcfg()
    w = window(); w["opened"] = NOW_TS - 3 * 3600 + 60
    with open(os.path.join(LD, "clip-window.json"), "w") as f:
        json.dump(w, f)
    check(send("/clip-door/window", "GET")[1] == b"open morning\n", "a window of 2 h 59 m is open")
    w["opened"] = NOW_TS - 3 * 3600
    with open(os.path.join(LD, "clip-window.json"), "w") as f:
        json.dump(w, f)
    check(send("/clip-door/window", "GET")[1] == b"closed\n", "a window 3 hours old is closed")
    refused("a call after 3 hours", "no window")
    check(door("open", "probe")[1] == "CLIP-SPEND morning 0 calls 0 refused 0 stopped 0\nopen probe cap 1\n",
          "open over an old window prints its close line first", OUTPUT[-1])

    reset(); seed(54)
    subprocess.run([sys.executable, "-I", os.path.join(D, "api_credits.py"), "alerts"], env=ENV, timeout=30)
    check(os.path.exists(os.path.join(LD, "ALERT-lane-course-handbook")), "the hourly alert fires at 90% of 60")
    for args in (["spend"], ["spend", "--fleet"]):
        out = subprocess.run([sys.executable, "-I", os.path.join(D, "api_credits.py")] + args, env=ENV, capture_output=True, text=True, timeout=30).stdout
        check(any("course-handbook" in l and "$  54.00" in l for l in out.splitlines()), "api-%s shows the lane" % " ".join(args), out)

    # --- the key and the bodies appear nowhere --------------------------------------------------------------------------
    door_log.flush(); door_log.seek(0)
    log = door_log.read()
    reset(); door("open", "morning"); send(); MODE["m"] = "stream"; send(); door("close")
    files = "".join(open(os.path.join(LD, n), errors="replace").read() for n in os.listdir(LD))
    door_log.seek(0)
    everything = log + door_log.read() + files + "".join(o for o in OUTPUT)
    check(KEY not in everything, "the fake key appears in no output, ledger or log")
    door_log.seek(0)
    check(MARK not in log + door_log.read() + files and "pong" not in files + log and "hb-door" not in files + log,
          "no word of a request body or an answer in the ledger, the window file or the log")
    check("status=200 cost=" in log and "Traceback" not in log, "the daemon logs one line per call and no traceback", log[-500:])
finally:
    daemon.kill()
    daemon.wait()

print("%d failed" % len(FAIL))
sys.exit(1 if FAIL else 0)
PYEOF
