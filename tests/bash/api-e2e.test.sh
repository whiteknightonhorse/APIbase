#!/usr/bin/env bash
# COURSE-E2E-LANE-1216/1 acceptance tests for api-e2e. Fixtures only: temp ledger, temp config, fixed clock,
# a fake claude that must never start. No network, no real credential.
set -u
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
D="${API_E2E_DIR:-$ROOT/scripts/api-credits}"      # the copy under test (mutation runs point it at a mutated copy)
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
unset API_CALL_TENANT TENANT
export API_SUDO="" API_HOME_BASE="$T/home" HOME="$T/home/apibase"; mkdir -p "$HOME"
export API_LEDGER_DIR="$T/ledger" API_CREDITS_NOW="2026-12-10T12:00:00Z" API_KEY_FILE="$T/keyfile"
cp "$ROOT/config/api-credits.json" "$T/cfg.json"; export API_CREDITS_CONFIG="$T/cfg.json"
mkdir -p "$API_LEDGER_DIR"
LEDGER="$API_LEDGER_DIR/2026-12-06.jsonl"
FAIL=0
ok(){ echo "PASS $1"; }
bad(){ echo "FAIL $1"; FAIL=1; }
cycle(){ echo '{"start":"2026-12-06","end":"2027-01-06"}' > "$API_LEDGER_DIR/cycle.json"; }
cycle
E="$D/api-e2e"
expect_rc(){ local want=$1 name=$2; shift 2; "$@" >"$T/out" 2>"$T/err"; local rc=$?; [ "$rc" = "$want" ] && ok "$name (rc=$rc)" || bad "$name (rc=$rc want $want): $(cat "$T/out" "$T/err")"; }
# one assistant line: id model in out cache_read cache_creation [1h part, -1 = no cache_creation object]
line(){ local id=$1 model=$2 i=$3 o=$4 cr=$5 cw=$6 h=${7:--1} cc=""
  [ "$h" -ge 0 ] && cc=",\"cache_creation\":{\"ephemeral_1h_input_tokens\":$h,\"ephemeral_5m_input_tokens\":$((cw-h))}"
  echo "{\"type\":\"assistant\",\"message\":{\"id\":\"$id\",\"model\":\"$model\",\"usage\":{\"input_tokens\":$i,\"output_tokens\":$o,\"cache_read_input_tokens\":$cr,\"cache_creation_input_tokens\":$cw$cc}}}"; }
S=claude-sonnet-5-5

# fixture A: sonnet (in 2, out 10, cache_read 0.1, cache_write 2.5 per MTok); m1 out 100000 then 200000 in a second file
mkdir -p "$T/a/sub" "$T/a/other"
{ line m1 $S 1000000 100000 0 0; line m2 $S 0 100000 1000000 0; echo 'not json'; echo '{"type":"user","message":{"content":"x"}}'
  line m4 $S 0 0 0 0; } > "$T/a/f1.jsonl"
{ line m1 $S 1000000 200000 0 0; line m3 $S 100000 0 0 400000; line m2 $S 0 100000 1000000 0; } > "$T/a/sub/f2.jsonl"
line m9 $S 99000000 0 0 0 > "$T/a/other/ignored.txt"
# m1 = 2.00+2.00, m2 = 1.00+0.10, m3 = 0.20+1.00 -> 6.30 ; m4 has zero usage and is skipped
expect_rc 0 "record fixture A" "$E" record --lane course-e2e --run runA --dir "$T/a"
[ "$(cat "$T/out")" = "recorded 3 messages, cost \$6.300000" ] && ok "(a) cost 6.30, n_messages counts each id once" || bad "(a) output: $(cat "$T/out")"
[ "$(jq -s 'length' "$LEDGER")" = 1 ] && jq -e ".kind == \"e2e\" and .lane == \"course-e2e\" and .model == \"$S\" and .n_messages == 3 and .cost_usd == 6.3 and .request_id == \"runA\" and .tenant == \"apibase\"" "$LEDGER" >/dev/null && ok "(a) ledger row shape" || bad "(a) row: $(cat "$LEDGER")"
[ "$(jq -r '[.input_tokens,.output_tokens,.cache_read,.cache_write,.cache_write_1h]|join(" ")' "$LEDGER")" = "1100000 300000 1000000 400000 0" ] && ok "(a) token fields are the per-id maxima" || bad "(a) tokens"

# (b) the second record changes nothing
cp "$LEDGER" "$T/ledger.before"
expect_rc 0 "(b) record again" "$E" record --lane course-e2e --run runA --dir "$T/a"
grep -q 'run already recorded; ledger unchanged' "$T/out" && cmp -s "$LEDGER" "$T/ledger.before" && [ "$(jq -s 'length' "$LEDGER")" = 1 ] && ok "(b) second record leaves the ledger unchanged" || bad "(b) ledger changed"

# (c) api-spend counts the lane and the total
"$D/api-spend" > "$T/spend"
grep -Eq '^course-e2e +\$ *6\.30 / \$150' "$T/spend" && grep -Eq '^total +\$ *6\.30 / \$480 \(soft\)' "$T/spend" && ok "(c) api-spend shows course-e2e 6.30 and total 6.30 of 480" || bad "(c) spend: $(cat "$T/spend")"

# (d) precheck
rm -f "$LEDGER"
expect_rc 0 "(d) empty ledger precheck" "$E" precheck --lane course-e2e
[ "$(cat "$T/out")" = "budget 25.00" ] && ok "(d) empty ledger -> budget 25.00" || bad "(d) budget: $(cat "$T/out")"
echo '{"ts":"2026-12-07T00:00:00Z","lane":"course-e2e","cost_usd":130}' > "$LEDGER"
expect_rc 0 "(d) lane total 130" "$E" precheck --lane course-e2e
[ "$(cat "$T/out")" = "budget 20.00" ] && ok "(d) lane total 130 -> budget 20.00" || bad "(d) budget 20: $(cat "$T/out")"
echo '{"ts":"2026-12-07T00:00:00Z","lane":"course-e2e","cost_usd":20}' >> "$LEDGER"
expect_rc 75 "(d) lane total 150 refused" "$E" precheck --lane course-e2e
grep -q '^api-e2e refused: ' "$T/err" && [ "$(wc -l < "$T/err")" = 1 ] && ok "(d) refusal is one api-e2e refused line" || bad "(d) refusal text"
echo '{"ts":"2026-12-07T00:00:00Z","lane":"batch","cost_usd":170}' > "$LEDGER"
expect_rc 75 "(d) ledger total over the stop refused" "$E" precheck --lane course-e2e
rm -f "$LEDGER"
touch "$API_LEDGER_DIR/HALT"; expect_rc 75 "(d) HALT refused" "$E" precheck --lane course-e2e; rm -f "$API_LEDGER_DIR/HALT"
touch "$API_LEDGER_DIR/HALT-fleet-total"; expect_rc 75 "(d) HALT-fleet-total refused" "$E" precheck --lane course-e2e; rm -f "$API_LEDGER_DIR/HALT-fleet-total"
mv "$API_LEDGER_DIR/cycle.json" "$T/cycle.json"; expect_rc 75 "(d) no cycle file refused" "$E" precheck --lane course-e2e; mv "$T/cycle.json" "$API_LEDGER_DIR/cycle.json"
API_CREDITS_NOW="2027-01-06T00:00:00Z" expect_rc 75 "(d) outside the cycle refused" "$E" precheck --lane course-e2e

# (e) meter: exit codes, nothing written
mkdir -p "$T/big" "$T/small"
line b1 $S 0 3000000 0 0 > "$T/big/t.jsonl"            # 30.00
line s1 $S 1000000 100000 0 0 > "$T/small/t.jsonl"     # 3.00
echo '{"ts":"2026-12-07T00:00:00Z","lane":"sweep","cost_usd":2}' > "$LEDGER"; cp "$LEDGER" "$T/ledger.before"
expect_rc 75 "(e) meter over the budget" "$E" meter --lane course-e2e --run big1 --dir "$T/big"
[ "$(cat "$T/out")" = 'run big1 $30.0000 of $25.00' ] && ok "(e) meter line" || bad "(e) meter line: $(cat "$T/out")"
expect_rc 0 "(e) meter under the budget" "$E" meter --lane course-e2e --run small1 --dir "$T/small"
touch "$API_LEDGER_DIR/HALT"; expect_rc 75 "(e) meter with HALT" "$E" meter --lane course-e2e --run small1 --dir "$T/small"; rm -f "$API_LEDGER_DIR/HALT"
cmp -s "$LEDGER" "$T/ledger.before" && [ "$(ls "$API_LEDGER_DIR")" = "2026-12-06.jsonl
cycle.json" ] && ok "(e) meter wrote nothing" || bad "(e) meter changed the ledger directory"
rm -f "$LEDGER"

# (f) model without a pricing row: highest output price row (fable, input 10), marked unpriced
mkdir -p "$T/f"; line f1 claude-opus-9-9 1000000 0 0 0 > "$T/f/t.jsonl"
expect_rc 0 "(f) record unknown model" "$E" record --lane course-e2e --run runF --dir "$T/f"
jq -e '.model == "claude-opus-9-9" and .cost_usd == 10 and .unpriced == true' "$LEDGER" >/dev/null && ok "(f) priced by the highest row, unpriced true" || bad "(f) row: $(cat "$LEDGER")"
rm -f "$LEDGER"

# (g) haiku over long_prompt_tokens: long row (in 0.5, out 2.5) = 0.075 + 0.025 ; one-hour write at input x 2
mkdir -p "$T/g"
{ line g1 claude-haiku-5-5 150000 10000 0 0; line g2 $S 0 0 0 1000000 400000; } > "$T/g/t.jsonl"
expect_rc 0 "(g) record long and one-hour" "$E" record --lane course-e2e --run runG --dir "$T/g"
# g2 = 600000 x 2.5 + 400000 x 2 x 2 = 1.50 + 1.60 = 3.10 ; total 3.20
jq -s -e 'map(select(.model=="claude-haiku-5-5"))[0]|.cost_usd == 0.1' "$LEDGER" >/dev/null && ok "(g) haiku long row" || bad "(g) haiku: $(cat "$LEDGER")"
jq -s -e "map(select(.model==\"$S\"))[0]|.cost_usd == 3.1 and .cache_write == 1000000 and .cache_write_1h == 400000 and (.unpriced//false) == false" "$LEDGER" >/dev/null && ok "(g) one-hour write uses the multiplier" || bad "(g) one-hour: $(cat "$LEDGER")"
[ "$(jq -s length "$LEDGER")" = 2 ] && grep -q 'recorded 2 messages, cost \$3.200000' "$T/out" && ok "(g) one row per model" || bad "(g) rows"
rm -f "$LEDGER"
mkdir -p "$T/none"; expect_rc 0 "record a run with no usage" "$E" record --lane course-e2e --run runN --dir "$T/none"
jq -e '.model == "none" and .cost_usd == 0 and .n_messages == 0' "$LEDGER" >/dev/null && ok "no usage -> one row, model none, cost 0" || bad "none row: $(cat "$LEDGER")"
rm -f "$LEDGER"

# (N3) MODEL56: equal token counts on the 5-5 and 5-6 sonnet give two rows with the same cost, both priced
mkdir -p "$T/n3"
{ line n1 $S 1000000 100000 1000000 100000; line n2 claude-sonnet-5-6 1000000 100000 1000000 100000; } > "$T/n3/t.jsonl"
expect_rc 0 "(N3) record 5-5 and 5-6" "$E" record --lane course-e2e --run runN3 --dir "$T/n3"
# each: 2.00 + 1.00 + 0.10 + 0.25 = 3.35
jq -s -e 'map(.model) == ["claude-sonnet-5-5","claude-sonnet-5-6"] and all(.[]; .cost_usd == 3.35 and (has("unpriced")|not))' "$LEDGER" >/dev/null && ok "(N3) two rows, same cost 3.35, neither unpriced" || bad "(N3) rows: $(cat "$LEDGER")"
rm -f "$LEDGER"

# (h) api-call must refuse the lane and never start claude
printf '#!/usr/bin/env bash\ntouch "%s/claude-started"\necho {}\n' "$T" > "$T/claude"; chmod +x "$T/claude"
printf 'ANTHROPIC_API%s=%s\n' _KEY fixture-value-not-a-key > "$T/keyfile"; chmod 600 "$T/keyfile"
API_CALL_CLAUDE_BIN="$T/claude" expect_rc 75 "(h) api-call --lane course-e2e refused" "$D/api-call" --lane course-e2e --model $S --max-turns 1
[ ! -e "$T/claude-started" ] && ok "(h) fake claude was not started" || bad "(h) claude started"

# (i) argument checks
expect_rc 75 "(i) --lane demo" "$E" precheck --lane demo
expect_rc 75 "(i) --lane demo record" "$E" record --lane demo --run r1 --dir "$T/a"
expect_rc 75 "(i) run id with a slash" "$E" record --lane course-e2e --run a/b --dir "$T/a"
expect_rc 75 "(i) --dir missing" "$E" meter --lane course-e2e --run r1 --dir "$T/nope"
expect_rc 75 "(i) bad subcommand" "$E" frob --lane course-e2e
[ ! -e "$LEDGER" ] && ok "(i) refusals wrote nothing" || bad "(i) ledger written"
grep -rq 'fixture-value-not-a-key' "$T/out" "$T/err" "$API_LEDGER_DIR" && bad "key value leaked" || ok "no key value in output or ledger"
exit $FAIL
