#!/usr/bin/env bash
# T-0969: prune_stale_anon_volumes removes only dangling 64-hex volumes older than 24 h. Fake docker; the real one is never called.
set -u
cd "$(dirname "$0")/../.." || exit 2
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
OLD="$(printf 'a%.0s' $(seq 1 64))"
NEW="$(printf 'b%.0s' $(seq 1 64))"
mkdir -p "$TMP/bin"
cat >"$TMP/bin/docker" <<FAKE
#!/usr/bin/env bash
case "\$1 \$2" in
  "volume ls") printf '%s\n' "$OLD" "$NEW" wp-v48_wp ;;
  "volume inspect")
    case "\${@: -1}" in
      $OLD) date -u -d '3 days ago' +%Y-%m-%dT%H:%M:%SZ ;;
      $NEW) date -u -d '1 hour ago' +%Y-%m-%dT%H:%M:%SZ ;;
      *) date -u -d '30 days ago' +%Y-%m-%dT%H:%M:%SZ ;;
    esac ;;
  "volume rm") shift 2; printf '%s\n' "\$@" >>"$TMP/removed" ;;
esac
exit 0
FAKE
chmod +x "$TMP/bin/docker"
touch "$TMP/removed"

FAILS=0
PATH="$TMP/bin:$PATH"
SCRIPT="${DISK_CLEANUP_SCRIPT:-scripts/disk-cleanup.sh}"
# shellcheck disable=SC1090,SC1091
source "$SCRIPT" >/dev/null
declare -F prune_stale_anon_volumes >/dev/null || { echo "FAIL function missing"; exit 1; }
prune_stale_anon_volumes >"$TMP/out"

[ "$(cat "$TMP/removed")" = "$OLD" ] && echo "ok   only the old 64-hex volume removed" || { echo "FAIL removed: $(cat "$TMP/removed")"; FAILS=1; }
grep -q 'Removed 1 stale' "$TMP/out" && echo "ok   count logged" || { echo "FAIL log: $(cat "$TMP/out")"; FAILS=1; }

# T-1298 (K1-K4), whole-script runs: every step runs and a failed step shows in the exit code.
# Every command that could touch the host is a stub; the real find runs only on the fixture folder.
# DISK_CLEANUP_SCRIPT points at a mutated copy.
set +e
REAL_FIND="$(command -v find)"
FIX="$TMP/fix"
STUBS="$TMP/stubs"
mkdir -p "$FIX" "$STUBS"
stub() { printf '#!/usr/bin/env bash\n%s\n' "$2" >"$STUBS/$1"; chmod +x "$STUBS/$1"; }
stub du 'echo "1 x"'
stub logrotate 'exit 0'
stub journalctl 'exit 0'
reset_stubs() {
    stub docker 'exit 0'
    stub df 'printf "Use%%\n 50%%\n"'
    stub find "[ \"\$1\" = \"$FIX\" ] || exit 0; exec $REAL_FIND \"\$@\""
}
run_script() { OUT="$(PATH="$STUBS:$PATH" TMP_DIR="$FIX" bash "$SCRIPT" 2>&1)"; RC=$?; }
check() { # <label> <command...>
    local label=$1
    shift
    if "$@"; then echo "ok   $label"; else echo "FAIL $label (rc=$RC)"; printf '%s\n' "$OUT"; FAILS=1; fi
}
# shellcheck disable=SC2329  # called through check
has() { grep -qF -- "$1" <<<"$OUT"; }
warns() { grep -c 'WARN  step ' <<<"$OUT"; }

reset_stubs
stub find 'printf "/x/one\n/x/two\n"; exit 1'
run_script
check 'K1 count of a failing find is logged' has 'Deleted 2 temp files'
check 'K1 usage line reached' has 'Disk usage 50%'
check 'K1 exit 0' [ "$RC" -eq 0 ]

reset_stubs
stub docker 'exit 1'
run_script
check 'K2 docker step warned' has 'WARN  step docker failed rc=1'
check 'K2 volumes step warned' has 'WARN  step volumes failed rc=1'
check 'K2 one warning per failed step' [ "$(warns)" -eq 2 ]
check 'K2 last prune still tried' has 'Docker old image prune'
check 'K2 tmp step ran' has 'Deleted 0 temp files'
check 'K2 usage line reached' has 'Disk usage 50%'
check 'K2 exit 3' [ "$RC" -eq 3 ]

reset_stubs
echo x >"$FIX/copied"
touch -d '30 days ago' "$FIX/copied"
run_script
check 'K3 tmp step ran' has 'temp files older than'
check 'K3 old mtime with a fresh ctime is kept' [ -f "$FIX/copied" ]
check 'K3 exit 0' [ "$RC" -eq 0 ]

reset_stubs
stub docker 'exit 1'
stub df 'printf "Use%%\n 90%%\n"'
run_script
check 'K4 a step failed' has 'WARN  step docker failed'
check 'K4 emergency prune ran' has 'Emergency image prune'
check 'K4 journal vacuum ran' has 'Vacuumed journald'
check 'K4 still critical' has 'Disk still at 90%'
check 'K4 exit 1' [ "$RC" -eq 1 ]
exit "$FAILS"
