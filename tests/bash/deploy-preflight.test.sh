#!/usr/bin/env bash
# T-9951: disk preflight of the deploy script and the failed-body-write message of smoke test step 4.
# No network, no docker. df is a stub through DEPLOY_DF. Mutation runs point PREFLIGHT_LIB / DEPLOY_SCRIPT /
# SMOKE_SCRIPT at a mutated copy.
set -u
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
LIB="${PREFLIGHT_LIB:-$ROOT/scripts/lib/deploy-preflight.sh}"
DEPLOY="${DEPLOY_SCRIPT:-$ROOT/scripts/deploy.sh}"
SMOKE="${SMOKE_SCRIPT:-$ROOT/scripts/smoke-test.sh}"
T="$(mktemp -d)"
trap 'chmod -R u+w "$T" 2>/dev/null; rm -rf "$T"' EXIT
FAIL=0
ok()  { echo "PASS $1"; }
bad() { echo "FAIL $1"; FAIL=1; }

# stub df: prints what $T/df.out holds
cat > "$T/df" <<EOF
#!/bin/bash
cat "$T/df.out"
EOF
chmod +x "$T/df"
export DEPLOY_DF="$T/df"
unset DEPLOY_MAX_USED_PCT DEPLOY_MIN_FREE_MB

# shellcheck source=/dev/null
. "$LIB"

# df_line <used_pct> <avail_mib>
set_df() {
  printf 'Filesystem     1024-blocks      Used Available Capacity Mounted on\n/dev/sda1        157197504 114955796 %s %s%% /\n' \
    "$(($2 * 1024))" "$1" > "$T/df.out"
}

run_pf() { OUT="$(deploy_preflight_disk /)"; RC=$?; }

# P1
set_df 50 60000; run_pf
{ [ "$RC" = 0 ] && [ -z "$OUT" ]; } && ok "P1 50% used, 60000 MiB free -> rc 0, no output" || bad "P1 rc=$RC out='$OUT'"

# P2
set_df 95 60000; run_pf
{ [ "$RC" = 1 ] && [[ "$OUT" == *"95%"* ]] && [[ "$OUT" == *"limit 90%"* ]]; } && ok "P2 95% used -> rc 1, names 95 and 90" || bad "P2 rc=$RC out='$OUT'"

# P3
set_df 80 2000; run_pf
{ [ "$RC" = 1 ] && [[ "$OUT" == *"2000 MiB free"* ]] && [[ "$OUT" == *"8192 MiB free"* ]]; } && ok "P3 80% used, 2000 MiB free -> rc 1, names 2000 and 8192" || bad "P3 rc=$RC out='$OUT'"

# P4
echo "garbage" > "$T/df.out"; run_pf
{ [ "$RC" = 1 ] && [[ "$OUT" == *"df not readable"* ]]; } && ok "P4 garbage -> rc 1, df not readable" || bad "P4 rc=$RC out='$OUT'"

# P5 static
bash -n "$DEPLOY" && ok "P5a bash -n deploy script" || bad "P5a bash -n deploy script"
bash -n "$SMOKE" && ok "P5b bash -n smoke test" || bad "P5b bash -n smoke test"
call_ln="$(grep -n '^preflight_line="\$(deploy_preflight_disk' "$DEPLOY" | head -1 | cut -d: -f1)"
pull_ln="$(grep -n 'docker compose pull\|COMPOSE_CMD pull' "$DEPLOY" | head -1 | cut -d: -f1)"
co_ln="$(grep -n '^git checkout --detach "\$NEW_SHA"' "$DEPLOY" | head -1 | cut -d: -f1)"
if [ -n "$call_ln" ] && [ -n "$pull_ln" ] && [ -n "$co_ln" ] && [ "$call_ln" -lt "$pull_ln" ] && [ "$call_ln" -lt "$co_ln" ]; then
  ok "P5c preflight call (line $call_ln) before pull ($pull_ln) and checkout ($co_ln)"
else
  bad "P5c order: call=$call_ln pull=$pull_ln checkout=$co_ln"
fi

# P6 step 4 block with an unusable TMPDIR
awk '/^echo -n "4\/10/{p=1} /^# 5\. Tool quality/{p=0} p' "$SMOKE" > "$T/step4.sh"
[ -s "$T/step4.sh" ] || bad "P6 could not extract step 4 block"
mkdir "$T/ro"; chmod 555 "$T/ro"
TD="$T/ro"; [ -w "$T/ro" ] && TD="$T/ro/missing"   # running as root: read-only is not enforced, use a missing dir
P6OUT="$(TMPDIR="$TD" API_URL="http://127.0.0.1:1" bash -c 'pass(){ echo "  PASS"; }; fail(){ echo "  FAIL: $1"; }; . "$1"' _ "$T/step4.sh" 2>&1)"
[[ "$P6OUT" == *"cannot write the response body"* ]] && ok "P6 read-only TMPDIR -> cannot write the response body" || bad "P6 out='$P6OUT'"

[ "$FAIL" = 0 ] && echo "deploy-preflight: all passed" || echo "deploy-preflight: FAILED"
exit "$FAIL"
