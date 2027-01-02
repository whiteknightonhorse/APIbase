#!/usr/bin/env bash
# disk-cleanup.sh — Daily disk maintenance for apibase.pro (Hetzner 150GB)
# Runs via systemd timer: apibase-disk-cleanup.timer (01:00 UTC daily)
# Idempotent, safe to run manually at any time.
# Exit code: 1 = disk still >= CRIT after the emergency cleanup; else 3 = a step failed; else 0.

set -euo pipefail

WARN_THRESHOLD=70
CRIT_THRESHOLD=85
WAL_DIR="/opt/backups/pg/wal"
WAL_MAX_AGE_HOURS=24
TMP_MAX_AGE_DAYS=7
SYSLOG_ROTATE_SIZE_MB=100
TMP_DIR="${TMP_DIR:-/tmp}"
STEP_FAILED=0

log() { echo "[disk-cleanup] $(date -u '+%Y-%m-%dT%H:%M:%SZ') $1"; }

# Remove dangling anonymous volumes (64-hex names) older than 24h; named and younger volumes are never touched.
prune_stale_anon_volumes() {
    local now v created ts removed=0
    now=$(date +%s)
    local volumes
    volumes=$(docker volume ls -qf dangling=true 2>/dev/null) || return
    for v in $volumes; do
        [[ "$v" =~ ^[0-9a-f]{64}$ ]] || continue
        created=$(docker volume inspect -f '{{.CreatedAt}}' "$v" 2>/dev/null || true)
        ts=$(date -d "$created" +%s 2>/dev/null || echo "$now")
        [ $((now - ts)) -gt 86400 ] || continue
        if docker volume rm "$v" >/dev/null 2>&1; then
            removed=$((removed + 1))
        else
            log "WARN  Could not remove anonymous volume $v"
        fi
    done
    log "INFO  Removed $removed stale anonymous volumes (>24h)"
}

# 1) WAL rotation — delete files older than 24h
wal_rotate() {
    local count
    if [ ! -d "$WAL_DIR" ]; then
        log "INFO  WAL directory $WAL_DIR does not exist, skipping"
        return 0
    fi
    count=$({ find "$WAL_DIR" -maxdepth 1 -type f -mmin +$((WAL_MAX_AGE_HOURS * 60)) -delete -print 2>/dev/null || true; } | wc -l)
    if [ "$count" -gt 0 ]; then
        log "INFO  Deleted $count WAL files older than ${WAL_MAX_AGE_HOURS}h"
    else
        log "INFO  No stale WAL files found"
    fi
}

# 2) Docker cleanup — every prune is tried; the step returns the last failure
docker_prune() {
    local pruned cache_pruned old_pruned rc=0

    # Dangling images
    pruned=$(docker image prune -f 2>/dev/null | tail -1) || rc=$?
    log "INFO  Docker dangling prune: $pruned"

    # 2b) Build cache cleanup (biggest disk hog — can grow to 30-40GB)
    cache_pruned=$(docker builder prune --all --force 2>/dev/null | tail -1) || rc=$?
    log "INFO  Docker build cache prune: $cache_pruned"

    # 2c) Remove unused images older than 48h (keeps currently running + recently built)
    old_pruned=$(docker image prune -a --filter "until=48h" --force 2>/dev/null | tail -1) || rc=$?
    log "INFO  Docker old image prune (>48h): $old_pruned"
    return "$rc"
}

# 3) /tmp cleanup — files whose content and status are both older than 7 days
tmp_cleanup() {
    local tmp_count
    tmp_count=$({ find "$TMP_DIR" -xdev -type f -mtime +"$TMP_MAX_AGE_DAYS" -ctime +"$TMP_MAX_AGE_DAYS" -delete -print 2>/dev/null || true; } | wc -l)
    log "INFO  Deleted $tmp_count temp files older than ${TMP_MAX_AGE_DAYS} days"
}

# 4) Force syslog rotation if syslog.1 > 100MB
syslog_rotate() {
    local syslog_size_mb
    [ -f /var/log/syslog.1 ] || return 0
    syslog_size_mb=$(du -m /var/log/syslog.1 2>/dev/null | cut -f1)
    if [ "${syslog_size_mb:-0}" -gt "$SYSLOG_ROTATE_SIZE_MB" ]; then
        logrotate -f /etc/logrotate.d/rsyslog 2>/dev/null || true
        log "INFO  Forced syslog rotation (syslog.1 was ${syslog_size_mb}MB)"
    fi
}

# Run one step with errexit on inside it; a failure is logged and remembered, never fatal.
# Not written as `"$@" || ...`: bash switches errexit off inside a function called that way.
step() {
    local name=$1 rc
    shift
    set +e
    (set -e; "$@")
    rc=$?
    set -e
    if [ "$rc" -ne 0 ]; then
        log "WARN  step $name failed rc=$rc"
        STEP_FAILED=1
    fi
}

# When sourced (tests), define the functions only.
if [ "${BASH_SOURCE[0]}" != "$0" ]; then return 0; fi

step wal wal_rotate
step docker docker_prune
# 2d) Stale anonymous volumes left by disposable containers
step volumes prune_stale_anon_volumes
step tmp tmp_cleanup
step syslog syslog_rotate

# 5) Disk usage check — escalate cleanup if needed
usage=$(df / --output=pcent | tail -1 | tr -d ' %')
if [ "$usage" -ge "$CRIT_THRESHOLD" ]; then
    log "CRIT  Disk usage ${usage}% >= ${CRIT_THRESHOLD}% — running emergency cleanup"

    # Emergency: prune ALL unused images (not just >48h)
    emerg_pruned=$(docker image prune -a --force 2>/dev/null | tail -1 || true)
    log "INFO  Emergency image prune: $emerg_pruned"

    # Emergency: clean Docker logs (can grow huge)
    find /var/lib/docker/containers/ -name "*-json.log" -size +50M -exec truncate -s 10M {} \; 2>/dev/null || true
    log "INFO  Truncated Docker container logs >50MB"

    # Emergency: clean old journal logs
    journalctl --vacuum-size=100M 2>/dev/null || true
    log "INFO  Vacuumed journald to 100MB"

    # Re-check
    usage_after=$(df / --output=pcent | tail -1 | tr -d ' %')
    if [ "$usage_after" -ge "$CRIT_THRESHOLD" ]; then
        log "CRIT  Disk still at ${usage_after}% after emergency cleanup — manual intervention needed"
        exit 1
    else
        log "INFO  Emergency cleanup successful: ${usage}% → ${usage_after}%"
    fi
elif [ "$usage" -ge "$WARN_THRESHOLD" ]; then
    log "WARN  Disk usage ${usage}% >= ${WARN_THRESHOLD}%"
else
    log "INFO  Disk usage ${usage}% — healthy"
fi

if [ "$STEP_FAILED" -ne 0 ]; then exit 3; fi
