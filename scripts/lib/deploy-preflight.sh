#!/bin/bash
# scripts/lib/deploy-preflight.sh -- T-9951. Host pre-flight checks for scripts/deploy.sh.
# Source (or eval) this file; do not execute. Functions only, no side effects.

# deploy_preflight_disk PATH
# Reads `${DEPLOY_DF:-df} -P PATH`. Returns 0 when the used percentage is at most
# ${DEPLOY_MAX_USED_PCT:-90} and the free space is at least ${DEPLOY_MIN_FREE_MB:-8192} MiB.
# Otherwise returns 1 and prints one line on stdout:
#   disk PATH: <used>% used, <free> MiB free; limit <pct>% used, <min> MiB free
# df output that cannot be parsed: rc 1, "disk PATH: df not readable".
deploy_preflight_disk() {
  local path="${1:?deploy_preflight_disk: path required}"
  local max_pct="${DEPLOY_MAX_USED_PCT:-90}" min_mb="${DEPLOY_MIN_FREE_MB:-8192}"
  local out line used_pct avail_kb free_mb
  out="$(${DEPLOY_DF:-df} -P "$path" 2>/dev/null)" || out=""
  line="$(printf '%s\n' "$out" | tail -n 1)"
  # POSIX df -P: Filesystem 1024-blocks Used Available Capacity Mounted-on
  avail_kb="$(printf '%s\n' "$line" | awk 'NF >= 6 { print $4 }')"
  used_pct="$(printf '%s\n' "$line" | awk 'NF >= 6 { print $5 }')"
  used_pct="${used_pct%\%}"
  if ! [[ "$avail_kb" =~ ^[0-9]+$ ]] || ! [[ "$used_pct" =~ ^[0-9]+$ ]]; then
    echo "disk ${path}: df not readable"
    return 1
  fi
  free_mb=$((avail_kb / 1024))
  if [ "$used_pct" -gt "$max_pct" ] || [ "$free_mb" -lt "$min_mb" ]; then
    echo "disk ${path}: ${used_pct}% used, ${free_mb} MiB free; limit ${max_pct}% used, ${min_mb} MiB free"
    return 1
  fi
  return 0
}
