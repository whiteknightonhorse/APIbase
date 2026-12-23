#!/usr/bin/env bash
# COURSE-VIDEO-LANE-1216/1: acceptance tests of the video door (daemon video_door.py + client video-door-client).
# A fake Messages endpoint on loopback, a fixture key file, a temp ledger, a temp config and API_CREDITS_NOW; no real
# network call, no model call, no real key, nothing under /home/course. VD_DIR selects the copy under test (mutation proofs).
set -u
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
R="$ROOT/scripts/api-credits"
D="${VD_DIR:-$R}"
T="$(mktemp -d)"; DPID=""; SPID=""
trap '[ -n "$DPID" ] && kill "$DPID" 2>/dev/null; [ -n "$SPID" ] && kill "$SPID" 2>/dev/null; rm -rf "$T"' EXIT
ME="$(id -un)"; MYUID="$(id -u)"
OTHER=""; for u in nobody root daemon; do uid="$(id -u "$u" 2>/dev/null)" && [ "$uid" != "$MYUID" ] && { OTHER="$u"; break; }; done
FAIL=0
ok(){ echo "PASS $1"; }
bad(){ echo "FAIL $1"; FAIL=1; }
[ -n "$OTHER" ] || { echo "FAIL no second user to test the peer check"; exit 1; }

KEY="fixture-credential-value-0123456789abcdef"
LD="$T/ledger"; LED="$LD/2026-11-08.jsonl"; F="$T/fake"; mkdir -p "$LD" "$F" "$T/keys" "$T/home/apibase" "$T/work" "$T/bin"
KEYFILE="$T/keys/anthropic.key"; printf 'ANTHROPIC_API%s=%s\n' _KEY "$KEY" > "$KEYFILE"; chmod 600 "$KEYFILE"
echo '{"start":"2026-11-08","end":"2026-12-06"}' > "$LD/cycle.json"
NOW="2026-11-20T12:00:00Z"
CFG="$T/cfg.json"
jq --arg k "$KEYFILE" --arg u "$ME" '.video_door.key_file=$k | .video_door.client_user=$u' "$ROOT/config/api-credits.json" > "$T/cfg.base.json"
setcfg(){ jq "$1" "$T/cfg.base.json" > "$CFG.tmp" && mv "$CFG.tmp" "$CFG"; }
setcfg '.'

cat > "$T/fake.py" <<'EOF'
import http.server, json, os, sys, threading, time
LOG, PORTF = sys.argv[1:3]
lock = threading.Lock()
st = {"n": 0, "inflight": 0, "max": 0}
def rd(name, default=""):
    try:
        return open(os.path.join(LOG, name)).read().strip() or default
    except OSError:
        return default
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        body = self.rfile.read(int(self.headers["content-length"]))
        with lock:
            st["n"] += 1; n = st["n"]; st["inflight"] += 1; st["max"] = max(st["max"], st["inflight"])
            open(os.path.join(LOG, "max"), "w").write(str(st["max"]))
        open(os.path.join(LOG, "req-%d.json" % n), "wb").write(body)
        open(os.path.join(LOG, "req-%d.hdr" % n), "w").write("%s\n%s\n%s\n" % (self.headers.get("x-api-key", ""), self.headers.get("anthropic-version", ""), self.path))
        code = 200
        with lock:
            mode = rd("mode", "ok")
            if mode.startswith("seq:"):
                codes = mode[4:].split(",")
                code = int(codes.pop(0))
                open(os.path.join(LOG, "mode"), "w").write("seq:" + ",".join(codes) if codes else "ok")
            elif mode.startswith("status:"):
                code = int(mode[7:])
        if mode == "slow":
            time.sleep(2)
        if code == 200:
            usage = json.loads(rd("usage.json", '{"input_tokens":100000,"output_tokens":50000,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}'))
            out = {"id": "msg_test1", "type": "message", "role": "assistant", "model": "x", "stop_reason": rd("stop", "end_turn"),
                   "content": [{"type": "text", "text": "po"}, {"type": "text", "text": "ng"}], "usage": usage}
        else:
            out = {"type": "error", "error": {"type": "invalid_request_error" if code == 400 else "api_error", "message": "x"}}
        b = json.dumps(out).encode()
        with lock:
            st["inflight"] -= 1
        self.send_response(code); self.send_header("content-type", "application/json"); self.send_header("content-length", str(len(b))); self.end_headers(); self.wfile.write(b)
class S(http.server.ThreadingHTTPServer):
    daemon_threads = True
s = S(("127.0.0.1", 0), H)
open(PORTF, "w").write(str(s.server_address[1]))
s.serve_forever()
EOF
python3 -I "$T/fake.py" "$F" "$T/port" & SPID=$!
for _ in $(seq 50); do [ -s "$T/port" ] && break; sleep 0.1; done

SOCK="vd-test-$$-$RANDOM"
: > "$T/door.log"
env HOME="$T/home/apibase" API_CREDITS_CONFIG="$CFG" API_LEDGER_DIR="$LD" API_CREDITS_NOW="$NOW" API_BATCH_BASE_URL="http://127.0.0.1:$(cat "$T/port")" \
  API_CALL_TENANT=apibase VIDEO_DOOR_SOCKET="$SOCK" VIDEO_DOOR_RETRY_DELAYS=0,0 "$D/video-door" serve 2> "$T/door.log" & DPID=$!
for _ in $(seq 50); do grep -q listening "$T/door.log" && break; sleep 0.1; done
grep -q listening "$T/door.log" || { echo "FAIL daemon did not start: $(cat "$T/door.log")"; exit 1; }

RC=0
cli(){ local p=$1; shift; printf '%s' "$p" | VIDEO_DOOR_SOCKET="$SOCK" VIDEO_DOOR_SERVER_USER="${SRVUSER:-$ME}" "$D/video-door-client" "$@" >"$T/o" 2>"$T/e"; RC=$?; cat "$T/o" "$T/e" >> "$T/all.txt"; }
nreq(){ ls "$F"/req-*.json 2>/dev/null | wc -l; }
lastreq(){ ls -v "$F"/req-*.json | tail -1; }
reset(){ rm -f "$F"/req-* "$F/mode" "$F/stop" "$F/usage.json" "$F/max" "$LD"/*.jsonl "$LD"/HALT*; setcfg '.'; chmod 600 "$KEYFILE"; }
rows(){ [ -e "$LED" ] && wc -l < "$LED" || echo 0; }
BASE=(--print --output-format json --no-session-persistence --model sonnet --setting-sources "" --disable-slash-commands --strict-mcp-config)
refused(){  # name, reason substring; runs a plain call and expects rc 75 with no request
  local name=$1 reason=$2 n0; n0=$(nreq)
  cli "hi" "${BASE[@]}" --tools ""
  [ "$RC" = 75 ] && [ "$(nreq)" = "$n0" ] && grep -q "video-door refused: .*$reason" "$T/e" && ok "$name (rc 75, no request)" || bad "$name (rc=$RC requests=$(nreq) err=$(cat "$T/e"))"
}

# (a) a text call
PROMPT_A="Summarise the lesson. QQQ-stdin-marker"
cli "$PROMPT_A" "${BASE[@]}" --system-prompt "SYS-marker text" --tools ""
R1="$(lastreq)"; H1="${R1%.json}.hdr"
[ "$RC" = 0 ] && ok "(a) text call rc 0" || bad "(a) text call rc=$RC err=$(cat "$T/e")"
[ "$(sed -n 1p "$H1")" = "$KEY" ] && [ "$(sed -n 2p "$H1")" = 2026-10-21 ] && [ "$(sed -n 3p "$H1")" = /v1/messages ] && ok "(a) endpoint saw the fixture key, the pinned version and the path" || bad "(a) headers"
[ "$(jq -r .model "$R1")" = claude-sonnet-5-6 ] && [ "$(jq -r .system "$R1")" = "SYS-marker text" ] && [ "$(jq -r '.messages[0].content[-1].text' "$R1")" = "$PROMPT_A" ] && [ "$(jq -r .max_tokens "$R1")" = 16000 ] && ok "(a) mapped model, system prompt and stdin in the request" || bad "(a) request body"
[ "$(jq -r '[has("tools"),has("thinking"),has("stream")]|any' "$R1")" = false ] && ok "(a) no tools, thinking or stream in the request" || bad "(a) extra request keys"
jq -e 'type=="object" and (keys==["duration_api_ms","duration_ms","is_error","num_turns","result","session_id","stop_reason","subtype","total_cost_usd","type","usage"]) and .type=="result" and .subtype=="success" and .is_error==false and .result=="pong" and .session_id=="msg_test1" and .num_turns==1 and .stop_reason=="end_turn" and (.usage|keys==["cache_creation_input_tokens","cache_read_input_tokens","input_tokens","output_tokens"]) and .usage.input_tokens==100000 and .usage.output_tokens==50000' "$T/o" >/dev/null && ok "(a) stdout is one envelope with the keys of the factory" || bad "(a) envelope: $(cat "$T/o")"
# hand computed: sonnet 100000 x $2 + 50000 x $10 per MTok = 0.2 + 0.5
[ "$(jq -r .cost_usd "$LED")" = 0.7 ] && [ "$(jq -r .total_cost_usd "$T/o")" = 0.7 ] && ok "(a) ledger cost 0.7 equals the hand computed number" || bad "(a) cost $(cat "$LED")"
jq -e '.kind=="door" and .lane=="course-video" and .model=="claude-sonnet-5-6" and .tenant=="apibase" and .input_tokens==100000 and .output_tokens==50000 and .cache_read==0 and .cache_write==0 and .request_id=="msg_test1" and (has("unpriced")|not) and (.ts|test("^2026-11-20T12:00:00Z$"))' "$LED" >/dev/null && ok "(a) ledger row shape (kind door)" || bad "(a) row shape: $(cat "$LED")"
# (m) api-spend after (a)
HOME="$T/home/apibase" API_CREDITS_CONFIG="$CFG" API_LEDGER_DIR="$LD" API_CREDITS_NOW="$NOW" "$R/api-spend" > "$T/spend" 2>&1
grep -q 'course-video .*0\.70 / \$150' "$T/spend" && ok "(m) api-spend prints the course-video line with that cost" || bad "(m) api-spend: $(cat "$T/spend")"
reset

# (b) a peer that is not client_user
setcfg ".video_door.client_user=\"$OTHER\""
BIG=$(head -c 300000 /dev/zero | tr '\0' x); BRC=75
for _ in $(seq 25); do cli "$BIG" "${BASE[@]}" --tools ""; [ "$RC" = 75 ] || { BRC=$RC; break; }; done
[ "$BRC" = 75 ] && [ "$(nreq)" = 0 ] && [ "$(rows)" = 0 ] && ok "(b) peer uid not client_user: rc 75 on 25 large calls, no request" || bad "(b) rc=$BRC requests=$(nreq)"
setcfg '.'

# (c) refusals
touch "$LD/HALT"; refused "(c) HALT" HALT; rm -f "$LD/HALT"
touch "$LD/HALT-fleet-total"; refused "(c) HALT-fleet-total" HALT; rm -f "$LD/HALT-fleet-total"
mv "$LD/cycle.json" "$T/cycle.keep"; refused "(c) no cycle file" cycle; mv "$T/cycle.keep" "$LD/cycle.json"
echo '{"ts":"2026-11-10T00:00:00Z","lane":"course-video","cost_usd":150}' > "$LED"; refused "(c) lane total 150" "lane cap"; rm -f "$LED"
setcfg '.video_door.daily_cap=10'
echo '{"ts":"2026-11-20T01:00:00Z","lane":"course-video","cost_usd":9.95}' > "$LED"; refused "(c) today's lane total at the daily cap" "daily cap"; rm -f "$LED"; setcfg '.'
echo '{"ts":"2026-11-10T00:00:00Z","lane":"overflow","cost_usd":162}' > "$LED"; refused "(c) ledger total 162" "total ledger"; rm -f "$LED"
setcfg '.pricing["claude-sonnet-5-6"].output=200'; refused "(c) estimate over 2" "per-call cap"; setcfg '.'
chmod 644 "$KEYFILE"; refused "(c) key file mode 0644" "0600"; chmod 600 "$KEYFILE"
mv "$KEYFILE" "$KEYFILE.x"; refused "(c) key file missing" "key file missing"; mv "$KEYFILE.x" "$KEYFILE"
setcfg '.video_door.max_prompt_chars=1'; refused "(c) prompt over max_prompt_chars" "prompt over"; setcfg '.'
cli "hi" "${BASE[@]}" --tools ""; [ "$RC" = 0 ] && ok "(c) after the refusals the same call passes" || bad "(c) control call rc=$RC $(cat "$T/e")"
reset

# (d) two calls at once
echo slow > "$F/mode"
for i in 1 2; do ( printf 'hi' | VIDEO_DOOR_SOCKET="$SOCK" VIDEO_DOOR_SERVER_USER="$ME" "$D/video-door-client" "${BASE[@]}" --tools "" > "$T/d$i.o" 2> "$T/d$i.e"; echo $? > "$T/d$i.rc" ) & done; wait %3 %4 2>/dev/null; sleep 0.2
while [ ! -e "$T/d1.rc" ] || [ ! -e "$T/d2.rc" ]; do sleep 0.2; done
cat "$T"/d?.o "$T"/d?.e >> "$T/all.txt"
[ "$(cat "$T/d1.rc")$(cat "$T/d2.rc")" = 00 ] && [ "$(cat "$F/max")" = 2 ] && ok "(d) two calls overlap at the endpoint" || bad "(d) overlap rc=$(cat "$T/d1.rc")/$(cat "$T/d2.rc") max=$(cat "$F/max" 2>/dev/null)"
[ "$(rows)" = 2 ] && [ "$(jq -s length "$LED")" = 2 ] && ok "(d) two ledger rows that each parse" || bad "(d) rows: $(cat "$LED")"
rm -f "$F"/req-* "$F/max" "$LD"/*.jsonl "$T"/d?.rc
# an estimate for 'hi' is 0.16; the lane total leaves room for one and a half of them
echo '{"ts":"2026-11-10T00:00:00Z","lane":"course-video","cost_usd":149.76}' > "$LED"
for i in 1 2; do ( printf 'hi' | VIDEO_DOOR_SOCKET="$SOCK" VIDEO_DOOR_SERVER_USER="$ME" "$D/video-door-client" "${BASE[@]}" --tools "" > "$T/d$i.o" 2> "$T/d$i.e"; echo $? > "$T/d$i.rc" ) & done
while [ ! -e "$T/d1.rc" ] || [ ! -e "$T/d2.rc" ]; do sleep 0.2; done
cat "$T"/d?.o "$T"/d?.e >> "$T/all.txt"
[ "$(printf '%s\n' "$(cat "$T/d1.rc")" "$(cat "$T/d2.rc")" | sort | tr '\n' ' ')" = "0 75 " ] && [ "$(nreq)" = 1 ] && ok "(d) room for one and a half: exactly one call sent, the other rc 75" || bad "(d) cap race rc=$(cat "$T/d1.rc")/$(cat "$T/d2.rc") requests=$(nreq)"
reset; rm -f "$T"/d?.rc

# (e) unsupported arguments
mkdir -p "$T/work/rel" "$T/pics/empty"; E="$T/pics/empty"; cd "$T/work" || exit 1
PIC=(--tools Read --allowed-tools Read --permission-mode dontAsk --add-dir "$E")
unsupported(){ local name=$1; shift; local n0; n0=$(nreq); cli "hi" "$@"
  [ "$RC" = 2 ] && [ "$(nreq)" = "$n0" ] && grep -q "video-door: unsupported argument" "$T/e" && ok "(e) $name: rc 2, no request" || bad "(e) $name (rc=$RC requests=$(nreq) err=$(cat "$T/e"))"; }
unsupported "--dangerously-skip-permissions" "${BASE[@]}" --tools "" --dangerously-skip-permissions
unsupported "--tools Bash" "${BASE[@]}" --tools Bash
unsupported "--mcp-config x" "${BASE[@]}" --tools "" --mcp-config x
unsupported "--output-format text" --print --output-format text --model sonnet --tools ""
unsupported "a positional word" "${BASE[@]}" --tools "" hello
unsupported "picture form with --allowed-tools Bash" "${BASE[@]}" --tools Read --allowed-tools Bash --permission-mode dontAsk --add-dir "$E"
unsupported "picture form with --permission-mode bypassPermissions" "${BASE[@]}" --tools Read --allowed-tools Read --permission-mode bypassPermissions --add-dir "$E"
unsupported "--permission-mode dontAsk with --tools empty" "${BASE[@]}" --permission-mode dontAsk --tools ""
unsupported "picture form without --allowed-tools" "${BASE[@]}" --tools Read --permission-mode dontAsk --add-dir "$E"
unsupported "picture form without --permission-mode" "${BASE[@]}" --tools Read --allowed-tools Read --add-dir "$E"
unsupported "--tools Read without --add-dir" "${BASE[@]}" --tools Read
unsupported "--add-dir as the last word" "${BASE[@]}" --tools Read --allowed-tools Read --permission-mode dontAsk --add-dir
unsupported "--add-dir with a relative directory" "${BASE[@]}" --tools Read --allowed-tools Read --permission-mode dontAsk --add-dir rel
unsupported "a missing --model" --print --output-format json --tools ""
cli "hi" "${BASE[@]}" "${PIC[@]}"; [ "$RC" = 0 ] && ok "(e) control: the full picture form with an empty directory passes" || bad "(e) control rc=$RC $(cat "$T/e")"
reset

# (f) the picture form exactly as buildArgs emits it
P="$T/pics"; D1="$P/dir1"; D2="$P/dir2"; mkdir -p "$D1" "$D2"
printf '\x89PNG\r\n\x1a\nDATA-A' > "$D1/a.png"; printf '\x89PNG\r\n\x1a\nDATA-B' > "$D1/b.png"; printf '\x89PNG\r\n\x1a\nDATA-E' > "$D2/e.png"
echo "not a picture" > "$P/note.txt"; ln -s "$P/note.txt" "$D1/c.png"; echo "not a picture either" > "$D1/d.png"
SYS="--add-dir is the first text of this system prompt"
FULL=("${BASE[@]}" --system-prompt "$SYS" --tools Read --allowed-tools Read --permission-mode dontAsk --add-dir "$D1" "$D2")
cli "Look at $D1/a.png and e.png now" "${FULL[@]}"
R2="$(lastreq 2>/dev/null)"
[ "$RC" = 0 ] && ok "(f) picture form: rc 0" || bad "(f) picture form rc=$RC err=$(cat "$T/e")"
[ -n "$R2" ] && [ "$(jq -r '[.messages[0].content[]|select(.type=="image")]|length' "$R2")" = 2 ] && [ "$(jq -r '.messages[0].content[0].source.data' "$R2")" = "$(base64 -w0 "$D1/a.png")" ] && [ "$(jq -r '.messages[0].content[1].source.data' "$R2")" = "$(base64 -w0 "$D2/e.png")" ] && [ "$(jq -r '.messages[0].content[0].source.media_type' "$R2")" = image/png ] && ok "(f) exactly two image blocks: the two named files, in order" || bad "(f) image blocks: $(jq -c '[.messages[0].content[]|.type]' "$R2" 2>/dev/null)"
[ -n "$R2" ] && [ "$(jq -r .system "$R2")" = "$SYS" ] && [ "$(jq -r '.messages[0].content[-1].type' "$R2")" = text ] && ok "(f) the system prompt arrives unchanged, the text block is last" || bad "(f) system prompt"
n0=$(nreq); cli "Look at d.png please" "${FULL[@]}"
[ "$RC" = 2 ] && [ "$(nreq)" = "$n0" ] && ok "(f) a prompt naming d.png (a text file named d.png): rc 2, no request" || bad "(f) d.png rc=$RC requests=$(nreq)"
n0=$(nreq); cli "Look at everything" "${FULL[@]}"
[ "$RC" = 2 ] && [ "$(nreq)" = "$n0" ] && ok "(f) no name in the prompt: all regular picture files go, d.png is refused: rc 2" || bad "(f) all-files rc=$RC requests=$(nreq)"
reset

# (g) pricing fallback and an unknown model
setcfg 'del(.pricing["claude-opus-5-6"])'
echo '{"input_tokens":1000,"output_tokens":500,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}' > "$F/usage.json"
cli "hi" --print --output-format json --model opus --tools ""
# hand computed at the highest row (fable 5.2: 10 / 50): 1000 x 10 + 500 x 50 = 0.035
[ "$RC" = 0 ] && [ "$(jq -r '[.model,.cost_usd,.unpriced]|join(" ")' "$LED")" = "claude-opus-5-6 0.035 true" ] && ok "(g) a model with no pricing row: priced by the highest row, unpriced true" || bad "(g) fallback rc=$RC row=$(cat "$LED" 2>/dev/null) err=$(cat "$T/e")"
n0=$(nreq); cli "hi" --print --output-format json --model gpt-9 --tools ""
[ "$RC" = 2 ] && [ "$(nreq)" = "$n0" ] && ok "(g) an unknown model name: rc 2, no request" || bad "(g) unknown model rc=$RC"
reset
echo '{"input_tokens":1000,"output_tokens":500,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}' > "$F/usage.json"
cli "hi" --print --output-format json --model claude-haiku-5-5 --tools ""
[ "$RC" = 0 ] && [ "$(jq -r .model "$(lastreq)")" = claude-haiku-5-5 ] && [ "$(jq -r .cost_usd "$LED")" = 0.00035 ] && [ "$(jq -r 'has("unpriced")' "$LED")" = false ] && ok "(g) a full model id is accepted; haiku priced at the full rate 0.00035" || bad "(g) haiku row $(cat "$LED")"
reset

# (N2) MODEL56: the 5-5 full id is no longer a map value; the 5-6 id is accepted and priced by its own row
echo '{"input_tokens":1000,"output_tokens":500,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}' > "$F/usage.json"
n0=$(nreq); cli "hi" --print --output-format json --model claude-sonnet-5-5 --tools ""
[ "$RC" = 2 ] && [ "$(nreq)" = "$n0" ] && [ "$(rows)" = 0 ] && grep -q "video-door: unsupported argument --model" "$T/e" && ok "(N2) --model claude-sonnet-5-5 refused: rc 2, no request" || bad "(N2) 5-5 rc=$RC err=$(cat "$T/e")"
cli "hi" --print --output-format json --model claude-sonnet-5-6 --tools ""
[ "$RC" = 0 ] && jq -e '.model=="claude-sonnet-5-6" and .cost_usd==0.007 and (has("unpriced")|not)' "$LED" >/dev/null && ok "(N2) claude-sonnet-5-6 accepted, priced 0.007, not unpriced" || bad "(N2) 5-6 rc=$RC row=$(cat "$LED" 2>/dev/null)"
reset

# (h) retries and a final failure
echo "seq:500,500,200" > "$F/mode"
cli "hi" "${BASE[@]}" --tools ""
[ "$RC" = 0 ] && [ "$(nreq)" = 3 ] && [ "$(rows)" = 1 ] && ok "(h) 500, 500, 200: three requests, one ledger row" || bad "(h) retries rc=$RC requests=$(nreq) rows=$(rows)"
reset; echo "status:400" > "$F/mode"
cli "hi" "${BASE[@]}" --tools ""
jq -e '.is_error==true and .result=="video-door: API error 400 invalid_request_error"' "$T/o" >/dev/null && [ "$RC" = 1 ] && [ "$(rows)" = 0 ] && [ "$(nreq)" = 1 ] && ok "(h) 400: rc 1, is_error true, no row, not retried" || bad "(h) 400 rc=$RC out=$(cat "$T/o") rows=$(rows)"
reset; echo "status:529" > "$F/mode"
cli "hi" "${BASE[@]}" --tools ""
[ "$RC" = 1 ] && [ "$(nreq)" = 3 ] && [ "$(rows)" = 0 ] && ok "(h) 529 three times: two retries, then rc 1 and no row" || bad "(h) 529 rc=$RC requests=$(nreq)"
reset

# (i) max_tokens
echo max_tokens > "$F/stop"
cli "hi" "${BASE[@]}" --tools ""
jq -e '.is_error==true and .subtype=="error_max_tokens" and .stop_reason=="max_tokens"' "$T/o" >/dev/null && [ "$RC" = 1 ] && [ "$(rows)" = 1 ] && ok "(i) stop_reason max_tokens: rc 1, is_error true, the row is written" || bad "(i) max_tokens rc=$RC rows=$(rows)"
reset

# (k) api-call never runs the lane
printf '#!/usr/bin/env bash\ntouch "%s/claude-ran"\necho {}\n' "$T" > "$T/bin/claude"; chmod +x "$T/bin/claude"
( unset API_CALL_CLAUDE_BIN; export PATH="$T/bin:$PATH" HOME="$T/home/apibase" API_CREDITS_CONFIG="$CFG" API_LEDGER_DIR="$LD" API_KEY_FILE="$KEYFILE" API_CREDITS_NOW="$NOW"
  "$R/api-call" --lane course-video --model claude-sonnet-5-6 --max-turns 1 > "$T/k.o" 2> "$T/k.e" ); krc=$?
[ "$krc" = 75 ] && [ ! -e "$T/claude-ran" ] && grep -q allowlist "$T/k.e" && ok "(k) api-call --lane course-video: rc 75, the fake claude was not started" || bad "(k) api-call rc=$krc $(cat "$T/k.e")"

# (l) no daemon, wrong server
n0=$(nreq); r0=$(rows)
printf 'hi' | VIDEO_DOOR_SOCKET="vd-none-$$" "$D/video-door-client" "${BASE[@]}" --tools "" > "$T/o" 2> "$T/e"; RC=$?
[ "$RC" = 69 ] && grep -q "video-door: door not running" "$T/e" && ok "(l) no daemon: rc 69 and the message" || bad "(l) no daemon rc=$RC $(cat "$T/e")"
SRVUSER="$OTHER" cli "hi" "${BASE[@]}" --tools ""
[ "$RC" = 69 ] && [ "$(nreq)" = "$n0" ] && [ "$(rows)" = "$r0" ] && ok "(l) a server whose uid is not VIDEO_DOOR_SERVER_USER: rc 69, nothing sent" || bad "(l) wrong server rc=$RC"
cli "hi" "${BASE[@]}" --tools ""; [ "$RC" = 0 ] && ok "(l) control: the right server user passes" || bad "(l) control rc=$RC"

# (j) the key and the prompt text occur nowhere
if grep -rqF "$KEY" "$LD" "$T/all.txt" "$T/door.log" "$T/k.o" "$T/k.e" "$T/spend"; then bad "(j) the fixture key leaked"; else ok "(j) the fixture key is in no stdout, stderr, daemon log or ledger line"; fi
if grep -rq "QQQ-stdin-marker\|SYS-marker" "$LD" "$T/door.log"; then bad "(j) prompt text in the ledger or the log"; else ok "(j) no prompt text in the ledger or the daemon log"; fi
grep -q 'model=claude-sonnet-5-6 rc=0 cost=' "$T/door.log" && ok "daemon logs one line per call: ts, model, rc, cost" || bad "daemon log line"
exit $FAIL
