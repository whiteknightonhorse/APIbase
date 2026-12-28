#!/usr/bin/env python3
"""COURSE-VIDEO-LANE-1216/1: the video door daemon. Subcommand: serve [course-video|course-support]. Stdlib only.

Two profiles, one program, one process each. course-video (default) is described below. course-support
(COURSE-LAPTOP-1215 ruling-225) is the fallback road of the student chat: a tool-less, one-turn claude CLI call
with the key, a command built by this process, guarded by the key file, the cycle window, its lane cap and its day
cap (HALT markers do not stop it), one ledger row per call.

One abstract unix socket, one thread per connection, one JSON line in and one JSON line out. The peer uid is read with
SO_PEERCRED and must be the uid of "client_user". Every call is guarded and reserved under one lock. A course-video
call is sent to the Messages API by this process (never through the claude CLI), metered from the answered usage and written to the ledger.
The key is read from the key file at each call and never printed, logged or written to the ledger.
Exit codes inside the answer: 0 ok, 1 API or model-call failure, 2 unsupported argument or image, 75 refused.
"""
import base64
import binascii
import json
import math
import os
import pwd
import shutil
import signal
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)  # python3 -I does not put the script directory on sys.path
from api_credits import (LEDGER_DIR, api_base, append_ledger, cost, load_config, now,  # noqa: E402
                         read_cycle, read_ledger, tenant_name, totals)

VAR = "ANTHROPIC_API" + "_KEY"
EX_REFUSED = 75
MAX_LINE = 200000000
NOVAL = ("--print", "-p", "--no-session-persistence", "--disable-slash-commands", "--strict-mcp-config")
ONEVAL = ("--output-format", "--model", "--setting-sources", "--system-prompt", "--tools", "--allowed-tools", "--permission-mode")
PICTURE = ("--tools", "--allowed-tools", "--permission-mode", "--add-dir")
SUPPORT_FLAGS = ("--print", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence")
SUPPORT_VALUES = ("--model", "--tools", "--disallowedTools", "--system-prompt")
PROFILES = {"course-video": "video_door", "course-support": "support_door"}  # profile -> config section
LOCK = threading.Lock()
RES = {"usd": 0.0}  # open reservations, USD; changed only under LOCK


class Refused(Exception):
    pass


class Unsupported(Exception):
    pass


def shown(a):
    return str(a)[:60].replace("\n", " ")


def parse_argv(argv, dcfg):
    """Strictly left to right. Returns {"model", "system"} or raises Unsupported(name)."""
    if not isinstance(argv, list) or not all(isinstance(a, str) for a in argv):
        raise Unsupported("argv")
    vals = {}
    first = {}  # picture-form member -> position in argv
    i = 0
    while i < len(argv):
        a = argv[i]
        pos = i
        i += 1
        if a in NOVAL:
            continue
        if a in ONEVAL:
            if i >= len(argv) or a in vals:
                raise Unsupported(a)
            v = argv[i]
            i += 1
            if a == "--output-format" and v != "json":
                raise Unsupported(a)
            if a == "--model" and v not in dcfg["models"] and v not in dcfg["models"].values():
                raise Unsupported(a)
            if a == "--tools" and v not in ("", "Read"):
                raise Unsupported(a)
            if a == "--allowed-tools" and v != "Read":
                raise Unsupported(a)
            if a == "--permission-mode" and v != "dontAsk":
                raise Unsupported(a)
            vals[a] = v
            if a in PICTURE and not (a == "--tools" and v == ""):
                first.setdefault(a, pos)
            continue
        if a == "--add-dir":
            j = i
            dirs = []
            while j < len(argv) and not argv[j].startswith("-"):
                dirs.append(argv[j])
                j += 1
            if not dirs or not all(d.startswith("/") for d in dirs):
                raise Unsupported(a)
            i = j
            first.setdefault(a, pos)
            continue
        raise Unsupported(a)
    if "--model" not in vals:
        raise Unsupported("--model")
    if first and len(first) != 4:
        raise Unsupported(min(first, key=lambda k: first[k]))
    m = vals["--model"]
    return {"model": dcfg["models"].get(m, m), "system": vals.get("--system-prompt", "")}


def sniff(raw):
    if raw.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if raw.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return "image/webp"
    if raw[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    return None


def decode_images(images, dcfg):
    """Returns a list of image content blocks; raises Unsupported on bad bytes or an oversized file."""
    blocks = []
    for im in images:
        try:
            raw = base64.b64decode(im["b64"], validate=True)
        except (binascii.Error, ValueError, KeyError, TypeError):
            raise Unsupported("image")
        if len(raw) > dcfg["max_image_bytes"]:
            raise Unsupported("image")
        mt = sniff(raw)
        if mt is None:
            raise Unsupported("image")
        blocks.append({"type": "image", "source": {"type": "base64", "media_type": mt, "data": im["b64"]}})
    return blocks


def price_row(cfg, model):
    pricing = cfg["pricing"]
    unpriced = model not in pricing
    return pricing[max(pricing, key=lambda m: pricing[m]["output"]) if unpriced else model], unpriced


def usd(cfg, p, i, o, cr, cw):
    if "long" in p and i + cr + cw > cfg.get("long_prompt_tokens", 100000):
        p = p["long"]
    return (i * p["input"] + o * p["output"] + cr * p["cache_read"] + cw * p["cache_write"]) / 1e6


def key_in_git_tree(path):
    d = os.path.dirname(os.path.abspath(path))
    while True:
        if os.path.exists(os.path.join(d, ".git")):
            return True
        up = os.path.dirname(d)
        if up == d:
            return False
        d = up


def read_key(path):
    try:
        with open(path) as f:
            lines = [ln.strip() for ln in f if ln.strip()]
    except OSError:
        return None
    for ln in lines:
        if ln.startswith("export "):
            ln = ln[7:]
        if ln.startswith(VAR + "="):
            return ln.split("=", 1)[1].strip().strip("'\"") or None
    return lines[0] if len(lines) == 1 else None


def halted():
    try:
        return any(n == "HALT" or n.startswith("HALT-") for n in os.listdir(LEDGER_DIR))
    except OSError:
        return False


def check_key_file(key_path):
    try:
        st = os.stat(key_path)
    except OSError:
        raise Refused("key file missing")
    if not stat.S_ISREG(st.st_mode) or stat.S_IMODE(st.st_mode) != 0o600:
        raise Refused("key file mode is not 0600")
    if st.st_uid != os.getuid():
        raise Refused("key file not owned by this user")
    if key_in_git_tree(key_path):
        raise Refused("key file inside a git work tree")


def guards(cfg, dcfg, stdin, system, n_images, price, key_path):
    """Called with LOCK held. Returns (estimate, cycle start, key) or raises Refused(reason)."""
    lane = dcfg["lane"]
    check_key_file(key_path)
    if halted():
        raise Refused("HALT marker present")
    cyc = read_cycle()
    if cyc is None:
        raise Refused("cycle file missing or invalid")
    t = now()
    if not (cyc[0] <= t < cyc[1]):
        raise Refused("outside the credit cycle window")
    if lane not in cfg["lane_caps"] or lane not in cfg["per_unit_caps"]:
        raise Refused("unknown lane")
    rows = read_ledger(cyc[0])
    lanes, total = totals(rows)
    if total >= cfg["non_overflow_total_stop"]:
        raise Refused("total ledger at or above $%s" % cfg["non_overflow_total_stop"])
    if len(stdin) > dcfg["max_prompt_chars"]:
        raise Refused("prompt over %d characters" % dcfg["max_prompt_chars"])
    if n_images > dcfg["max_images"]:
        raise Refused("more than %d images" % dcfg["max_images"])
    est = ((len(stdin) + len(system)) / 3.0 + 2000 * n_images) * price["input"] / 1e6 + dcfg["max_tokens"] * price["output"] / 1e6
    if est >= cfg["per_unit_caps"][lane]:
        raise Refused("estimate $%.2f at or over the $%s per-call cap" % (est, cfg["per_unit_caps"][lane]))
    if lanes.get(lane, 0.0) + RES["usd"] + est > cfg["lane_caps"][lane]:
        raise Refused("%s lane cap would be exceeded" % lane)
    today = t.strftime("%Y-%m-%d")
    spent = sum(cost(r) for r in rows if r.get("lane") == lane and str(r.get("ts", ""))[:10] == today)
    if spent + RES["usd"] + est > dcfg["daily_cap"]:
        raise Refused("%s daily cap would be exceeded" % lane)
    key = read_key(key_path)
    if key is None:
        raise Refused("key file has no credential")
    RES["usd"] += est
    return est, cyc[0], key


class ApiError(Exception):
    def __init__(self, status, kind):
        Exception.__init__(self, "%s %s" % (status, kind))
        self.status = status
        self.kind = kind


def api_once(cfg, key, data, timeout):
    req = urllib.request.Request(api_base(cfg) + "/v1/messages", data=data, method="POST")
    req.add_header("anthropic-version", cfg["anthropic_version"])
    req.add_header("content-type", "application/json")
    req.add_unredirected_header("x-api-key", key)  # never forwarded on a redirect
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
    except urllib.error.HTTPError as e:
        kind = ""
        try:
            kind = str(json.loads(e.read().decode("utf-8", "replace")).get("error", {}).get("type", ""))[:60]
        except Exception:
            pass
        raise ApiError(e.code, kind or "error")
    except (urllib.error.URLError, OSError, ValueError) as e:
        raise ApiError(0, "network_error_" + type(e).__name__)
    try:
        msg = json.loads(raw.decode("utf-8", "replace"))
    except ValueError:
        raise ApiError(200, "bad_response")
    if not isinstance(msg, dict) or not isinstance(msg.get("content"), list) or not isinstance(msg.get("usage"), dict):
        raise ApiError(200, "bad_response")
    return msg


def call_api(cfg, dcfg, key, body):
    data = json.dumps(body).encode("utf-8")
    delays = [float(x) for x in os.environ.get("VIDEO_DOOR_RETRY_DELAYS", "5,20").split(",") if x.strip()]
    attempt = 0
    while True:
        try:
            return api_once(cfg, key, data, dcfg["timeout_s"])
        except ApiError as e:
            if (e.status in (0, 429, 500, 502, 503, 529)) and attempt < len(delays) and attempt < 2:
                time.sleep(delays[attempt])
                attempt += 1
                continue
            raise


def envelope(is_error, subtype, result, msg_id="", ms=0, usage=None, total=0.0, stop=None):
    u = usage or {}
    return {"type": "result", "subtype": subtype, "is_error": is_error, "result": result, "session_id": msg_id,
            "num_turns": 1, "duration_ms": ms, "duration_api_ms": ms, "total_cost_usd": total, "stop_reason": stop,
            "usage": {"input_tokens": u.get("input_tokens", 0), "output_tokens": u.get("output_tokens", 0),
                      "cache_read_input_tokens": u.get("cache_read_input_tokens", 0),
                      "cache_creation_input_tokens": u.get("cache_creation_input_tokens", 0)}}


def num(v):
    return v if isinstance(v, int) and not isinstance(v, bool) and v > 0 else 0


def process(req, cfg, sem):
    """Returns (rc, stdout, stderr, cost, model)."""
    dcfg = cfg["video_door"]
    lane = dcfg["lane"]
    if not isinstance(req, dict) or not isinstance(req.get("stdin"), str) or not isinstance(req.get("images", []), list) \
            or not all(isinstance(x, dict) for x in req.get("images", [])):
        return 2, "", "video-door: unsupported argument request\n", 0.0, "-"
    try:
        opts = parse_argv(req.get("argv"), dcfg)
    except Unsupported as e:
        return 2, "", "video-door: unsupported argument %s\n" % shown(e), 0.0, "-"
    model, system, stdin, images = opts["model"], opts["system"], req["stdin"], req.get("images", [])
    try:
        blocks = decode_images(images, dcfg) if len(images) <= dcfg["max_images"] else []
    except Unsupported as e:
        return 2, "", "video-door: unsupported argument %s\n" % shown(e), 0.0, model
    price, unpriced = price_row(cfg, model)
    key_path = os.path.expanduser(dcfg["key_file"])
    with sem:
        with LOCK:
            try:
                est, start, key = guards(cfg, dcfg, stdin, system, len(images), price, key_path)
            except Refused as e:
                return EX_REFUSED, "", "video-door refused: %s\n" % e, 0.0, model
        t0 = time.time()
        try:
            body = {"model": model, "max_tokens": dcfg["max_tokens"],
                    "messages": [{"role": "user", "content": blocks + [{"type": "text", "text": stdin}]}]}
            if system:
                body["system"] = system
            try:
                msg = call_api(cfg, dcfg, key, body)
            except ApiError as e:
                text = "video-door: API error %s %s" % (e.status, e.kind)
                return 1, json.dumps(envelope(True, "error", text)) + "\n", "", 0.0, model
            ms = int((time.time() - t0) * 1000)
            u = msg["usage"]
            i_, o_, cr, cw = num(u.get("input_tokens")), num(u.get("output_tokens")), num(u.get("cache_read_input_tokens")), \
                num(u.get("cache_creation_input_tokens"))
            c = round(usd(cfg, price, i_, o_, cr, cw), 6)
            row = {"ts": now().strftime("%Y-%m-%dT%H:%M:%SZ"), "tenant": tenant_name(), "kind": "door", "lane": lane,
                   "model": model, "input_tokens": i_, "output_tokens": o_, "cache_read": cr, "cache_write": cw,
                   "cost_usd": c, "request_id": str(msg.get("id") or "")}
            if unpriced:
                row["unpriced"] = True
            with LOCK:
                append_ledger(start, row)
                RES["usd"] -= est
                est = 0.0
            text = "".join(b.get("text", "") for b in msg["content"] if isinstance(b, dict) and b.get("type") == "text")
            stop = msg.get("stop_reason")
            usage = {"input_tokens": i_, "output_tokens": o_, "cache_read_input_tokens": cr, "cache_creation_input_tokens": cw}
            if stop == "max_tokens":
                env = envelope(True, "error_max_tokens", "video-door: stop_reason max_tokens", row["request_id"], ms, usage, c, stop)
                return 1, json.dumps(env) + "\n", "", c, model
            env = envelope(False, "success", text, row["request_id"], ms, usage, c, stop)
            return 0, json.dumps(env) + "\n", "", c, model
        finally:
            if est:
                with LOCK:
                    RES["usd"] -= est


def parse_support(argv, dcfg):
    """The words of the support profile, any order, each at most once. Returns (model id, system) or None."""
    if not isinstance(argv, list) or not all(isinstance(a, str) and "\0" not in a for a in argv):
        return None
    vals = {}
    i = 0
    while i < len(argv):
        a = argv[i]
        i += 1
        if a in vals or a not in SUPPORT_FLAGS + SUPPORT_VALUES:
            return None
        if a in SUPPORT_FLAGS:
            vals[a] = True
            continue
        if i >= len(argv):
            return None
        vals[a] = argv[i]
        i += 1
    model = vals.get("--model")
    system = vals.get("--system-prompt")
    if model not in dcfg["models"] or system is None or len(system) > dcfg["max_system_chars"]:
        return None
    if vals.get("--tools", "") != "":
        return None
    return dcfg["models"][model], system


def support_guards(cfg, dcfg, key_path):
    """Called with LOCK held. Returns (budget, cycle start, key) or raises Refused(reason). No HALT check: students first."""
    lane = dcfg["lane"]
    check_key_file(key_path)
    cyc = read_cycle()
    if cyc is None:
        raise Refused("cycle file missing or invalid")
    t = now()
    if not (cyc[0] <= t < cyc[1]):
        raise Refused("outside the credit cycle window")
    if lane not in cfg["lane_caps"] or lane not in cfg["call_budget_usd"]:
        raise Refused("unknown lane")
    budget = cfg["call_budget_usd"][lane]
    rows = read_ledger(cyc[0])
    if totals(rows)[0].get(lane, 0.0) + RES["usd"] + budget > cfg["lane_caps"][lane]:
        raise Refused("%s lane cap would be exceeded" % lane)
    today = t.strftime("%Y-%m-%d")
    spent = sum(cost(r) for r in rows if r.get("lane") == lane and str(r.get("ts", ""))[:10] == today)
    if spent + RES["usd"] + budget > dcfg["daily_cap"]:
        raise Refused("%s daily cap would be exceeded" % lane)
    key = read_key(key_path)
    if key is None:
        raise Refused("key file has no credential")
    RES["usd"] += budget
    return budget, cyc[0], key


def claude_bin():
    """The real CLI, not ~/bin/claude: that guard answers rc 0 with no output while the fleet is paused."""
    if os.environ.get("API_CALL_CLAUDE_BIN"):
        return os.environ["API_CALL_CLAUDE_BIN"]  # an override that cannot start never falls back to another binary
    path = os.path.expanduser("~/.local/claude/current/bin/claude")
    return path if os.access(path, os.X_OK) else "/usr/bin/claude"


def run_claude(cmd, key, data, timeout):
    """One CLI call from an empty directory with an empty HOME. Returns (rc, stdout bytes); rc None = time limit.
    Raises OSError when the CLI cannot start (then nothing was sent)."""
    tmp = tempfile.mkdtemp(prefix="support-door-")
    try:
        work, home = os.path.join(tmp, "work"), os.path.join(tmp, "home")
        os.mkdir(work)
        os.mkdir(home)
        env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": home, "LANG": "C.UTF-8", VAR: key,
               "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB": "1", "DISABLE_AUTOUPDATER": "1", "API_CALL_CHILD": "1"}
        p = subprocess.Popen(cmd, cwd=work, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                             stderr=subprocess.DEVNULL, start_new_session=True)
        rc = None
        try:
            out = p.communicate(data, timeout=timeout)[0]
            rc = p.returncode
        except subprocess.TimeoutExpired:
            out = b""
        finally:
            try:
                os.killpg(p.pid, signal.SIGKILL)  # nothing of the call outlives it
            except OSError:
                pass
            if rc is None:
                try:
                    p.communicate(timeout=5)
                except (OSError, ValueError, subprocess.SubprocessError):
                    pass
        return rc, out
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def process_support(req, cfg, sem):
    """Profile course-support. Returns (rc, stdout, stderr, cost, model)."""
    dcfg = cfg["support_door"]

    def no(rc, reason, model="-"):
        return rc, "", "video-door refused: %s\n" % reason, 0.0, model

    if not isinstance(req, dict) or not isinstance(req.get("stdin"), str):
        return no(2, "argument not allowed")
    if req.get("images"):
        return no(2, "no pictures on this lane")
    opts = parse_support(req.get("argv"), dcfg)
    if opts is None:
        return no(2, "argument not allowed")
    model, system = opts
    if len(req["stdin"]) > dcfg["max_prompt_chars"]:
        return no(2, "prompt over %d characters" % dcfg["max_prompt_chars"], model)
    data = req["stdin"].encode("utf-8", "replace")
    key_path = os.path.expanduser(dcfg["key_file"])
    with sem:
        with LOCK:
            try:
                budget, start, key = support_guards(cfg, dcfg, key_path)
            except Refused as e:
                return no(EX_REFUSED, e, model)
        try:
            cmd = [claude_bin(), "-p", "--bare", "--output-format", "json", "--model", model, "--max-turns", "1",
                   "--max-budget-usd", str(budget), "--tools", "", "--setting-sources", "", "--strict-mcp-config",
                   "--disable-slash-commands", "--no-session-persistence", "--system-prompt", system]
            try:
                rc, out = run_claude(cmd, key, data, dcfg["timeout_s"])
            except OSError:
                return 1, "", "video-door: model call could not start\n", 0.0, model
            try:
                ans = json.loads(out.decode("utf-8", "replace"))
            except ValueError:
                ans = None
            ans = ans if isinstance(ans, dict) else {}
            u = ans.get("usage") if isinstance(ans.get("usage"), dict) else {}
            c = ans.get("total_cost_usd")
            metered = isinstance(c, (int, float)) and not isinstance(c, bool) and math.isfinite(c) and c >= 0
            c = round(float(c), 6) if metered else float(budget)
            row = {"ts": now().strftime("%Y-%m-%dT%H:%M:%SZ"), "tenant": dcfg["tenant"], "kind": "door",
                   "lane": dcfg["lane"], "model": model, "input_tokens": num(u.get("input_tokens")),
                   "output_tokens": num(u.get("output_tokens")), "cache_read": num(u.get("cache_read_input_tokens")),
                   "cache_write": num(u.get("cache_creation_input_tokens")), "cost_usd": c,
                   "request_id": str(ans.get("session_id") or "")}
            if not metered:
                row["unmetered"] = True
            with LOCK:
                append_ledger(start, row)
                RES["usd"] -= budget
                budget = 0.0
            if rc is None:
                return 1, "", "video-door: model call over %s s\n" % dcfg["timeout_s"], c, model
            text = ans.get("result")
            if rc != 0 or ans.get("is_error") is not False or not isinstance(text, str) or not text.strip():
                return 1, "", "video-door: model call failed\n", c, model
            return 0, text + "\n", "", c, model
        finally:
            if budget:
                with LOCK:
                    RES["usd"] -= budget


def read_line(conn):
    buf = b""
    while b"\n" not in buf:
        chunk = conn.recv(1 << 20)
        if not chunk:
            break
        buf += chunk
        if len(buf) > MAX_LINE:
            raise ValueError("line too long")
    return buf.split(b"\n", 1)[0]


def log(model, rc, c):
    print("%s model=%s rc=%d cost=%.6f" % (now().strftime("%Y-%m-%dT%H:%M:%SZ"), model, rc, c), file=sys.stderr, flush=True)


def answer(conn, rc, out, err):
    conn.sendall((json.dumps({"rc": rc, "stdout": out, "stderr": err}) + "\n").encode("utf-8"))


def client_uid(cfg, section):
    try:
        return pwd.getpwnam(cfg[section]["client_user"]).pw_uid
    except (KeyError, TypeError):
        return None


def handle(conn, sem, section):
    rc, model, c = 1, "-", 0.0
    try:
        conn.settimeout(120)
        uid = struct.unpack("3i", conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")))[1]
        cfg = load_config()
        allowed_uid = client_uid(cfg, section)
        if uid != allowed_uid:
            rc = EX_REFUSED
            answer(conn, rc, "", "video-door refused: peer not allowed\n")
            return
        try:
            req = json.loads(read_line(conn).decode("utf-8", "replace"))
        except ValueError:
            rc = 2
            answer(conn, rc, "", "video-door: unsupported argument request\n")
            return
        conn.settimeout(None)
        run = process_support if section == "support_door" else process
        rc, out, err, c, model = run(req, cfg, sem)
        answer(conn, rc, out, err)
    except Exception as e:  # never print the request or the key; the type name only
        rc = 1
        try:
            answer(conn, 1, "", "video-door: internal error %s\n" % type(e).__name__)
        except OSError:
            pass
    finally:
        log(model, rc, c)
        conn.close()


def serve(section):
    cfg = load_config()
    name = os.environ.get("VIDEO_DOOR_SOCKET") or cfg[section]["socket"]
    sem = threading.BoundedSemaphore(int(cfg[section]["max_parallel"]))
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        s.bind(b"\0" + name.encode())
    except OSError as e:
        print("video-door: cannot listen (%s)" % type(e).__name__, file=sys.stderr)
        return 1
    s.listen(16)
    print("%s video-door listening" % now().strftime("%Y-%m-%dT%H:%M:%SZ"), file=sys.stderr, flush=True)
    while True:
        conn, _ = s.accept()
        threading.Thread(target=handle, args=(conn, sem, section), daemon=True).start()


def main():
    args = sys.argv[1:]
    if args[:1] == ["serve"] and len(args) <= 2:
        profile = args[1] if len(args) == 2 else "course-video"
        if profile in PROFILES:
            return serve(PROFILES[profile])
    print("usage: video_door.py serve [course-video|course-support]", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main())
