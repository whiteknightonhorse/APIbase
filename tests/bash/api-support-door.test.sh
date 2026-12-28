#!/usr/bin/env bash
# COURSE-LAPTOP-1215 ruling-225: acceptance tests of the video door profile course-support. A fake claude, a fixture key
# file, a temp ledger, a temp config and API_CREDITS_NOW; no network call, no model call, no real key, nothing under
# /home/course. VD_DIR selects the copy under test (mutation proofs).
set -u
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
R="$ROOT/scripts/api-credits"
D="${VD_DIR:-$R}"
T="$(mktemp -d)"; DPID=""; D2PID=""
trap '[ -n "$DPID" ] && kill "$DPID" 2>/dev/null; [ -n "$D2PID" ] && kill "$D2PID" 2>/dev/null; rm -rf "$T"' EXIT
ME="$(id -un)"; MYUID="$(id -u)"
OTHER=""; for u in nobody root daemon; do uid="$(id -u "$u" 2>/dev/null)" && [ "$uid" != "$MYUID" ] && { OTHER="$u"; break; }; done
FAIL=0
ok(){ echo "PASS $1"; }
bad(){ echo "FAIL $1"; FAIL=1; }
[ -n "$OTHER" ] || { echo "FAIL no second user to test the peer check"; exit 1; }

KEY="fixture-credential-value-0123456789abcdef"
LD="$T/ledger"; LED="$LD/2026-11-08.jsonl"; F="$T/fake"; mkdir -p "$LD" "$F" "$T/keys" "$T/home/apibase" "$T/empty" "$T/pics"
KEYFILE="$T/keys/anthropic.key"; printf 'ANTHROPIC_API%s=%s\n' _KEY "$KEY" > "$KEYFILE"; chmod 600 "$KEYFILE"
CYCLE='{"start":"2026-11-08","end":"2026-12-06"}'; echo "$CYCLE" > "$LD/cycle.json"
NOW="2026-11-20T12:00:00Z"
CFG="$T/cfg.json"
jq --arg k "$KEYFILE" --arg u "$ME" '.support_door.key_file=$k | .support_door.client_user=$u | .support_door.timeout_s=3 | .video_door.key_file=$k | .video_door.client_user=$u' "$ROOT/config/api-credits.json" > "$T/cfg.base.json"
setcfg(){ jq "$1" "$T/cfg.base.json" > "$CFG.tmp" && mv "$CFG.tmp" "$CFG"; }
setcfg '.'

# The fake CLI: records what it was started with and answers by the mode file. The key itself is never written down.
cat > "$F/claude" <<'EOF'
#!/usr/bin/env python3
import hashlib, json, os, subprocess, sys, time
here = os.path.dirname(os.path.abspath(__file__))
def rd(name, default=""):
    try:
        return open(os.path.join(here, name)).read().strip() or default
    except OSError:
        return default
stdin = sys.stdin.read()
key = os.environ.get("ANTHROPIC_API" + "_KEY", "")
env = {k: v for k, v in os.environ.items() if "KEY" not in k}
rec = {"argv": sys.argv[1:], "cwd": os.getcwd(), "cwd_files": os.listdir("."), "env": env, "stdin_len": len(stdin),
       "stdin_head": stdin[:40], "key_sha": hashlib.sha256(key.encode()).hexdigest()}
with open(os.path.join(here, "calls"), "a") as f:
    f.write(json.dumps(rec) + "\n")
mode = rd("mode", "ok")
out = {"type": "result", "subtype": "success", "is_error": False, "result": "pong", "session_id": "sess_test1",
       "total_cost_usd": 0.0123, "usage": {"input_tokens": 1000, "output_tokens": 50,
       "cache_read_input_tokens": 7, "cache_creation_input_tokens": 3}}
if mode == "slow":
    time.sleep(1.5)
if mode == "hang":
    child = subprocess.Popen(["sleep", "30"])
    open(os.path.join(here, "child.pid"), "w").write(str(child.pid))
    time.sleep(30)
if mode == "nojson":
    print("You have hit your session limit")
    sys.exit(0)
if mode == "silent":
    sys.exit(0)
if mode in ("empty", "blank"):
    out["result"] = "" if mode == "empty" else " \n\t"
if mode == "nocost":
    del out["total_cost_usd"]
if mode == "iserror":
    out.update(is_error=True, subtype="error", result="LIMIT-TEXT-marker")
    print(json.dumps(out))
    sys.exit(1)
print(json.dumps(out))
EOF
chmod +x "$F/claude"

SOCK="sd-test-$$-$RANDOM"
: > "$T/door.log"
start_door(){  # claude binary
  env HOME="$T/home/apibase" API_CREDITS_CONFIG="$CFG" API_LEDGER_DIR="$LD" API_CREDITS_NOW="$NOW" API_CALL_CLAUDE_BIN="$1" \
    API_CALL_TENANT=apibase VIDEO_DOOR_SOCKET="$SOCK" "$D/video-door" serve course-support 2>> "$T/door.log" & DPID=$!
  for _ in $(seq 50); do grep -q listening "$T/door.log" && break; sleep 0.1; done
  grep -q listening "$T/door.log" || { echo "FAIL daemon did not start: $(cat "$T/door.log")"; exit 1; }
}
start_door "$F/claude"

RC=0
cli(){ local p=$1; shift; printf '%s' "$p" | VIDEO_DOOR_SOCKET="$SOCK" VIDEO_DOOR_SERVER_USER="$ME" timeout 60 "$D/video-door-client" "$@" >"$T/o" 2>"$T/e"; RC=$?; cat "$T/o" "$T/e" >> "$T/all.txt"; }
ncall(){ [ -e "$F/calls" ] && wc -l < "$F/calls" || echo 0; }
last(){ tail -1 "$F/calls"; }
rows(){ [ -e "$LED" ] && wc -l < "$LED" || echo 0; }
reset(){ rm -f "$F/calls" "$F/mode" "$LD"/*.jsonl "$LD"/HALT* "$LD"/ALERT-*; echo "$CYCLE" > "$LD/cycle.json"; setcfg '.'; chmod 600 "$KEYFILE"; }
# The words support.model of the course sends.
BASE=(--print --model haiku --tools "" --disallowedTools "Bash,Read" --strict-mcp-config --disable-slash-commands --no-session-persistence --system-prompt "SYS-marker answer in one word")

# accepted words
cli "QQQ-stdin-marker say pong" "${BASE[@]}"
[ "$RC" = 0 ] && [ "$(cat "$T/o")" = pong ] && [ ! -s "$T/e" ] && ok "accepted words: rc 0 and stdout is the result text alone" || bad "accepted rc=$RC out=$(cat "$T/o") err=$(cat "$T/e")"
WANT='["-p","--bare","--output-format","json","--model","claude-haiku-5-5","--max-turns","1","--max-budget-usd","0.5","--tools","","--setting-sources","","--strict-mcp-config","--disable-slash-commands","--no-session-persistence","--system-prompt","SYS-marker answer in one word"]'
[ "$(last | jq -c .argv)" = "$WANT" ] && ok "the door builds the command itself: mapped model, one turn, no tool, json, budget" || bad "argv: $(last | jq -c .argv)"
last | jq -e --arg h "$T/home/apibase" '.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=="1" and .env.HOME!=$h and .cwd_files==[] and .stdin_head=="QQQ-stdin-marker say pong"' >/dev/null && ok "scrub set, empty directory, a HOME of its own, the prompt on stdin" || bad "env/cwd: $(last)"
[ "$(last | jq -r .key_sha)" = "$(printf '%s' "$KEY" | sha256sum | cut -d' ' -f1)" ] && ok "the CLI got the key of the key file" || bad "key not passed"
jq -e '.lane=="course-support" and .tenant=="course" and .kind=="door" and .model=="claude-haiku-5-5" and .cost_usd==0.0123 and .input_tokens==1000 and .output_tokens==50 and .cache_read==7 and .cache_write==3 and .request_id=="sess_test1" and (has("unmetered")|not)' "$LED" >/dev/null && [ "$(rows)" = 1 ] && ok "one ledger row: lane, tenant course, model, usage, cost from total_cost_usd" || bad "row: $(cat "$LED")"
cli "hi" --system-prompt "s" --model sonnet
[ "$RC" = 0 ] && [ "$(last | jq -r '.argv[5]')" = claude-sonnet-5-6 ] && ok "model and system prompt alone, in any order: sonnet is mapped" || bad "minimal rc=$RC $(cat "$T/e")"
reset

# refusals: rc 2 with one line, no model process, no row
refused2(){ local name=$1 line=$2; shift 2
  cli "${IN:-hi}" "$@"
  [ "$RC" = 2 ] && [ "$(cat "$T/e")" = "video-door refused: $line" ] && [ ! -s "$T/o" ] && [ "$(ncall)" = 0 ] && [ "$(rows)" = 0 ] && ok "$name: rc 2, no model process" || bad "$name (rc=$RC calls=$(ncall) err=$(cat "$T/e"))"
  rm -f "$F/calls" "$LD"/*.jsonl; }
NA="argument not allowed"
refused2 "--add-dir x" "$NA" "${BASE[@]}" --add-dir "$T/empty"
refused2 "--settings" "$NA" "${BASE[@]}" --settings x
refused2 "--permission-mode" "$NA" "${BASE[@]}" --permission-mode dontAsk
refused2 "--max-turns" "$NA" "${BASE[@]}" --max-turns 5
refused2 "--max-budget-usd" "$NA" "${BASE[@]}" --max-budget-usd 100
refused2 "--output-format" "$NA" "${BASE[@]}" --output-format json
refused2 "--allowed-tools" "$NA" "${BASE[@]}" --allowed-tools Read
refused2 "a positional word" "$NA" "${BASE[@]}" hello
refused2 "-p" "$NA" "${BASE[@]}" -p
refused2 "--print twice" "$NA" "${BASE[@]}" --print
refused2 "--model twice" "$NA" "${BASE[@]}" --model sonnet
refused2 "--model opus" "$NA" --model opus --system-prompt s
refused2 "a model id" "$NA" --model claude-sonnet-5-6 --system-prompt s
refused2 "--tools Read" "$NA" --model haiku --system-prompt s --tools Read
refused2 "no --model" "$NA" --system-prompt s
refused2 "no --system-prompt" "$NA" --model haiku
refused2 "--disallowedTools without a value" "$NA" --model haiku --system-prompt s --disallowedTools
refused2 "a system prompt of 20001 characters" "$NA" --model haiku --system-prompt "$(head -c 20001 /dev/zero | tr '\0' s)"
printf '\x89PNG\r\n\x1a\nDATA' > "$T/pics/a.png"
refused2 "a picture" "no pictures on this lane" "${BASE[@]}" --add-dir "$T/pics"
IN="$(head -c 300000 /dev/zero | tr '\0' x)"  # a plain shell variable: this size does not fit in the environment
refused2 "a 300 KB stdin" "prompt over 200000 characters" "${BASE[@]}"
IN="$(head -c 200001 /dev/zero | tr '\0' x)"
refused2 "200001 characters of stdin" "prompt over 200000 characters" "${BASE[@]}"
unset IN
cli "$(head -c 200000 /dev/zero | tr '\0' x)" --model haiku --system-prompt "$(head -c 20000 /dev/zero | tr '\0' s)"
[ "$RC" = 0 ] && [ "$(last | jq -r .stdin_len)" = 200000 ] && ok "200000 characters of stdin and a 20000 system prompt pass" || bad "limits rc=$RC $(cat "$T/e")"
reset

# a peer that is not the client user
setcfg ".support_door.client_user=\"$OTHER\""
cli "hi" "${BASE[@]}"
[ "$RC" = 75 ] && grep -q "video-door refused: peer not allowed" "$T/e" && [ "$(ncall)" = 0 ] && [ "$(rows)" = 0 ] && ok "peer is not the client user: rc 75, no model process" || bad "peer rc=$RC $(cat "$T/e")"
reset

# guards: rc 75 with one line, no model process
refused75(){ local name=$1 line=$2 r0; r0=$(rows)
  cli "hi" "${BASE[@]}"
  [ "$RC" = 75 ] && [ "$(wc -l < "$T/e")" = 1 ] && grep -q "^video-door refused: .*$line" "$T/e" && [ "$(ncall)" = 0 ] && [ "$(rows)" = "$r0" ] && ok "$name: rc 75, no model process" || bad "$name (rc=$RC calls=$(ncall) err=$(cat "$T/e"))"
  rm -f "$F/calls"; }
led(){ echo "{\"ts\":\"$1\",\"lane\":\"$2\",\"cost_usd\":$3}" > "$LED"; }
mv "$KEYFILE" "$KEYFILE.x"; refused75 "key file missing" "key file missing"; mv "$KEYFILE.x" "$KEYFILE"
chmod 644 "$KEYFILE"; refused75 "key file mode 0644" "0600"; chmod 600 "$KEYFILE"
rm "$LD/cycle.json"; refused75 "no cycle file" "cycle"; echo '{"start":"2026-10-08","end":"2026-11-08"}' > "$LD/cycle.json"; refused75 "outside the cycle" "cycle window"; echo "$CYCLE" > "$LD/cycle.json"
led 2026-11-10T00:00:00Z course-support 40; refused75 "ledger at the lane cap" "lane cap"
led 2026-11-10T00:00:00Z course-support 39.6; refused75 "no room for one call budget under the lane cap" "lane cap"
led 2026-11-20T01:00:00Z course-support 6; refused75 "ledger at the day cap" "daily cap"
led 2026-11-20T01:00:00Z course-support 5.6; refused75 "no room for one call budget under the day cap" "daily cap"
led 2026-11-19T23:00:00Z course-support 6; cli "hi" "${BASE[@]}"; [ "$RC" = 0 ] && ok "yesterday's spend does not count for the day cap" || bad "yesterday rc=$RC $(cat "$T/e")"
reset

# markers and the fleet stop do not stop this lane
for m in HALT HALT-fleet-total HALT-overflow; do
  touch "$LD/$m"; cli "hi" "${BASE[@]}"; [ "$RC" = 0 ] && ok "$m present: the call passes" || bad "$m rc=$RC $(cat "$T/e")"; rm -f "$LD/$m"
done
reset; led 2026-11-10T00:00:00Z overflow 162; cli "hi" "${BASE[@]}"; [ "$RC" = 0 ] && ok "ledger total 162: the call passes" || bad "total rc=$RC $(cat "$T/e")"
reset

# calls without a usable answer
unmetered(){ jq -s -e '.[-1] | .cost_usd==0.5 and .unmetered==true and .lane=="course-support" and .tenant=="course"' "$LED" >/dev/null 2>&1; }
echo nocost > "$F/mode"; cli "hi" "${BASE[@]}"
[ "$RC" = 0 ] && unmetered && ok "an answer without a cost: charged at the call budget, unmetered" || bad "nocost rc=$RC row=$(cat "$LED" 2>/dev/null)"
reset; echo nojson > "$F/mode"; cli "hi" "${BASE[@]}"
[ "$RC" = 1 ] && [ ! -s "$T/o" ] && unmetered && ok "rc 0 with plain text: rc 1, the text is not an answer, charged at the call budget" || bad "nojson rc=$RC out=$(cat "$T/o") row=$(cat "$LED" 2>/dev/null)"
reset; echo silent > "$F/mode"; cli "hi" "${BASE[@]}"
[ "$RC" = 1 ] && [ ! -s "$T/o" ] && unmetered && ok "rc 0 with no output at all: rc 1, never a success, charged at the call budget" || bad "silent rc=$RC out=$(cat "$T/o") row=$(cat "$LED" 2>/dev/null)"
for m in empty blank; do
  reset; echo $m > "$F/mode"; cli "hi" "${BASE[@]}"
  [ "$RC" = 1 ] && [ ! -s "$T/o" ] && grep -q "video-door: model call failed" "$T/e" && [ "$(jq -r .cost_usd "$LED")" = 0.0123 ] && ok "rc 0 with a $m result: rc 1, never a success, its cost is in the ledger" || bad "$m rc=$RC out=$(cat "$T/o") row=$(cat "$LED" 2>/dev/null)"
done
reset; echo iserror > "$F/mode"; cli "hi" "${BASE[@]}"
[ "$RC" = 1 ] && [ ! -s "$T/o" ] && ! grep -q LIMIT-TEXT "$T/e" && [ "$(jq -r .cost_usd "$LED")" = 0.0123 ] && ok "an error answer: rc 1, its text is not passed on, its cost is in the ledger" || bad "iserror rc=$RC out=$(cat "$T/o") row=$(cat "$LED" 2>/dev/null)"
reset; echo hang > "$F/mode"; t0=$(date +%s); cli "hi" "${BASE[@]}"; t1=$(date +%s)
[ "$RC" = 1 ] && grep -q "video-door: model call over 3 s" "$T/e" && [ $((t1 - t0)) -lt 15 ] && unmetered && [ "$(rows)" = 1 ] && ok "over the time limit: rc 1 and a row at the call budget" || bad "timeout rc=$RC secs=$((t1 - t0)) err=$(cat "$T/e") row=$(cat "$LED" 2>/dev/null)"
sleep 0.3; CH="$(cat "$F/child.pid" 2>/dev/null)"; [ -n "$CH" ] && ! grep -q '^State:[[:space:]]*[RSD]' "/proc/$CH/status" 2>/dev/null && ok "the child process of the timed-out CLI is killed with it" || bad "child $CH still alive"
reset

# two calls at once with room for one and a half budgets
echo slow > "$F/mode"; led 2026-11-20T01:00:00Z course-support 5.25
for i in 1 2; do ( printf 'hi' | VIDEO_DOOR_SOCKET="$SOCK" VIDEO_DOOR_SERVER_USER="$ME" "$D/video-door-client" "${BASE[@]}" > "$T/d$i.o" 2> "$T/d$i.e"; echo $? > "$T/d$i.rc" ) & done
while [ ! -s "$T/d1.rc" ] || [ ! -s "$T/d2.rc" ]; do sleep 0.2; done
cat "$T"/d?.o "$T"/d?.e >> "$T/all.txt"
[ "$(cat "$T/d1.rc" "$T/d2.rc" | sort | tr '\n' ' ')" = "0 75 " ] && [ "$(ncall)" = 1 ] && ok "the open reservation counts: one call runs, the other is rc 75" || bad "race rc=$(cat "$T/d1.rc")/$(cat "$T/d2.rc") calls=$(ncall)"
reset

# api-spend, api-spend --fleet and the hourly alert show the lane
led 2026-11-20T01:00:00Z course-support 36
ENVS=(HOME="$T/home/apibase" API_CREDITS_CONFIG="$CFG" API_LEDGER_DIR="$LD" API_CREDITS_NOW="$NOW" API_SUDO="" API_HOME_BASE="$T/home")
env "${ENVS[@]}" "$R/api-spend" > "$T/spend" 2>&1
grep -Eq '^course-support +\$ *36\.00 / \$40' "$T/spend" && ok "api-spend shows the lane" || bad "api-spend: $(cat "$T/spend")"
env "${ENVS[@]}" "$R/api-spend" --fleet > "$T/fleet" 2>&1
grep -Eq '^fleet +course-support +\$ *36\.00 / \$40' "$T/fleet" && ok "api-spend --fleet shows the lane" || bad "fleet: $(cat "$T/fleet")"
: > "$T/tick"; env "${ENVS[@]}" "$R/api-spend-cron" "$T/tick"
grep -q 'API credits alert: course-support lane \$36\.00 at 90% of \$40 (reached your api credit limit)' "$T/tick" && ok "the hourly cron alerts at 90% of the lane" || bad "alert: $(cat "$T/tick")"
reset

# both profiles run at the same time; an unknown profile does not start
SOCK2="sd-video-$$-$RANDOM"; : > "$T/video.log"
env HOME="$T/home/apibase" API_CREDITS_CONFIG="$CFG" API_LEDGER_DIR="$LD" API_CREDITS_NOW="$NOW" VIDEO_DOOR_SOCKET="$SOCK2" "$D/video-door" serve 2> "$T/video.log" & D2PID=$!
for _ in $(seq 50); do grep -q listening "$T/video.log" && break; sleep 0.1; done
cli "hi" "${BASE[@]}"
printf 'hi' | VIDEO_DOOR_SOCKET="$SOCK2" VIDEO_DOOR_SERVER_USER="$ME" "$D/video-door-client" "${BASE[@]}" > "$T/vo" 2> "$T/ve"; vrc=$?
[ "$RC" = 0 ] && [ "$vrc" = 2 ] && grep -q "video-door: unsupported argument --disallowedTools" "$T/ve" && ok "both profiles run at once; the video profile answers as before" || bad "two doors rc=$RC video=$vrc $(cat "$T/ve")"
"$D/video-door" serve nothing 2> "$T/u.e"; [ $? = 2 ] && ok "an unknown profile: rc 2" || bad "unknown profile"
reset

# a CLI that cannot start: nothing was sent, no row
kill "$DPID"; wait "$DPID" 2>/dev/null; : > "$T/door.log.1"; cat "$T/door.log" >> "$T/door.log.1"; : > "$T/door.log"
start_door "$F/no-such-claude"
cli "hi" "${BASE[@]}"
[ "$RC" = 1 ] && grep -q "video-door: model call could not start" "$T/e" && [ "$(rows)" = 0 ] && ok "a CLI that cannot start: rc 1, no row, no other binary is tried" || bad "nostart rc=$RC $(cat "$T/e") rows=$(rows)"
kill "$DPID"; wait "$DPID" 2>/dev/null; DPID=""; cat "$T/door.log" >> "$T/door.log.1"; : > "$T/door.log"
start_door "$F/claude"
cli "QQQ-stdin-marker" "${BASE[@]}"
cat "$T/door.log" >> "$T/door.log.1"

# the key and the prompt texts occur nowhere
if grep -rqF "$KEY" "$LD" "$T/all.txt" "$T/door.log.1" "$T/video.log" "$F/calls" "$T/spend" "$T/fleet" "$T/tick"; then bad "the fixture key leaked"; else ok "the fixture key is in no output, ledger or log"; fi
if grep -rq "QQQ-stdin-marker\|SYS-marker" "$LD" "$T/door.log.1"; then bad "prompt text in the ledger or the log"; else ok "no prompt or system prompt text in the ledger or the log"; fi
exit $FAIL
