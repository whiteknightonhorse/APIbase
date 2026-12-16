#!/usr/bin/env bash
# APIbase.pro — Deploy & Rollback Script (§12.222)
#
# Deploys a specific commit SHA to production.
# On smoke test failure, automatically rolls back to the last successful SHA.
#
# Usage:
#   ./scripts/deploy.sh <commit-sha>
#
# Requirements:
#   - Docker Compose available
#   - App at /home/apibase/apibase
#   - scripts/smoke-test.sh available
#   - GHCR images already pushed for the given SHA
set -euo pipefail

NEW_SHA="${1:?Usage: deploy.sh <commit-sha>}"
APP_DIR="/home/apibase/apibase"
COMPOSE_CMD="docker compose -f docker-compose.yml -f docker-compose.prod.yml"
LAST_GOOD_FILE="${APP_DIR}/.last-successful-sha"
READINESS_TIMEOUT=60
READINESS_INTERVAL=2
# nginx's own exposed port -- every check below already goes THROUGH nginx, not
# straight to a backend container: only nginx has a host port mapping in
# docker-compose.yml, api/worker/outbox-worker do not.
HEALTH_URL="http://127.0.0.1:8880"
STATIC_RELEASES_DIR="${APP_DIR}/static-releases"
STATIC_LINK="${APP_DIR}/static-current"

cd "$APP_DIR"

echo "[deploy] Starting deploy: sha-${NEW_SHA}"

# ---------------------------------------------------------------------------
# T-0139: page immediately when F2 aborts, instead of relying on
# deploy-tree-dirty-alert.py's 30min grace-period cron -- that window exists
# to protect a legitimate long-lived hotfix (nginx.conf) from false alarms,
# but it is also the exact window a deploy can land in and abort silently
# (2026-09-17, run 35186972660: dirty at 05:30, ABORT at 05:45:10, watchdog
# wouldn't have paged until 06:00). The watchdog stays owner of long-lived
# dirt; this is the immediate signal for the moment F2 actually bites.
# No git operation here touches the working tree: fetch/rev-parse/hash-object
# only. Never auto-revert, never auto-commit (T-20 prohibition still stands).
deploy_alert() {
  local text="$1" label="${2:-alert}"
  # T-0575: the one sender is ~/taskloop/lib/tg.sh (it writes the delivery line); this tree's own env file.
  local tg_lib="${TG_LIB:-$HOME/taskloop/lib/tg.sh}"
  if [ ! -f "$tg_lib" ]; then
    echo "[deploy] ${label}: ${tg_lib} missing, no page sent"
    return
  fi
  # shellcheck disable=SC1090
  . "$tg_lib"
  if TG_ENV_FILE="${APP_DIR}/scripts/night-orchestra/state/tg.env" tg_send "$text"; then
    echo "[deploy] ${label}: sent"
  else
    echo "[deploy] ${label}: send FAILED (see tg-delivery.log)"
  fi
}

f2_alert() {
  local run_id="${GITHUB_RUN_ID:-unknown}"
  local text="[apibase] 🔴 deploy sha-${NEW_SHA} ABORTED at F2: deploy tree dirty (run ${run_id})"
  local porcelain status path incoming current
  porcelain="$(git status --porcelain)"
  git fetch origin main --quiet >/dev/null 2>&1 || true

  while IFS= read -r line; do
    [ -z "$line" ] && continue
    text="${text}
${line}"
    status="${line:0:2}"
    path="${line:3}"
    if [ "$status" = " M" ]; then
      incoming="$(git rev-parse "${NEW_SHA}:${path}" 2>/dev/null)" || incoming="n/a"
      current="$(git hash-object "$path" 2>/dev/null)" || current="n/a"
      if [ "$incoming" = "n/a" ] || [ "$current" = "n/a" ]; then
        text="${text}
compare: n/a"
      elif [ "$incoming" = "$current" ]; then
        text="${text}
identical to incoming commit -- safe: git checkout -- ${path}"
      else
        text="${text}
DIFFERS -- do not discard, land it in apibase-fleet first"
      fi
    fi
  done <<EOF
${porcelain}
EOF

  text="${text}
then: gh run rerun ${run_id} --failed"

  deploy_alert "$text" "F2 alert"
}

# ---------------------------------------------------------------------------
# F2 guard: never touch a dirty working tree
# ---------------------------------------------------------------------------
# This directory doubles as a live hands-on development workspace between
# deploys. An unconditional hard-reset here has already silently destroyed a
# session's uncommitted edits to 10 tracked files once (env.ts, app.ts,
# registry.ts, tool-definitions.ts, schemas/index.ts, cache.stage.ts,
# schema.prisma, tool_provider_config.yaml, content-moderation-classes.json,
# .env.example). Refuse instead of guessing which side "wins".
if [ -n "$(git status --porcelain)" ]; then
  echo "[deploy] ABORT: working tree has uncommitted changes -- refusing to touch it" >&2
  git status --porcelain >&2
  f2_alert
  exit 1
fi

# ---------------------------------------------------------------------------
# Checkout the EXACT commit being deployed (F2 fix)
# ---------------------------------------------------------------------------
# Previously: `git fetch origin main && git reset --hard origin/main`, which
# checks out whatever origin/main happens to be AT THE MOMENT this script
# runs -- not necessarily $NEW_SHA. nginx.conf and static/ are bind-mounted
# straight from this working tree, so if a second promotion landed on main
# between this release's image build and this script running, nginx would
# serve a NEWER commit's config than the sha-$NEW_SHA images just pulled:
# two different releases running as one.
#
# Live incident this caused: curl /connect/device/vendors -> 404 in
# production for 40 minutes, because nginx.conf on disk was ahead of the
# running image. check-mount-nginx-parity.py stayed green throughout --
# it only ever compares router files to nginx/nginx.conf IN THE REPO, never
# the actually-served pair.
echo "[deploy] Checking out exact commit sha-${NEW_SHA}"
git fetch origin main

# T-0289: refuse a held REJECTED commit (promotion lock extended to deploy). Nothing is touched
# yet, so no rollback is needed. Fail-closed when the lib is unreadable; bypass only via env.
# The lib is read from NEW_SHA itself: the tree is still on the previous commit here, so the
# first deploy that ships the lib would not find it on disk.
lock_lib_src="$(git show "${NEW_SHA}:scripts/lib/deploy-lock.sh")" || {
  echo "[deploy] ABORT: scripts/lib/deploy-lock.sh missing in sha-${NEW_SHA}" >&2
  deploy_alert "[apibase] 🔴 deploy sha-${NEW_SHA} ABORTED: deploy-lock lib missing in commit" "deploy lock"
  exit 1
}
eval "$lock_lib_src"
lock_rc=0
lock_base="$(cat "$LAST_GOOD_FILE" 2>/dev/null || true)"
echo "[deploy] deploy lock range: ${lock_base:-<full ancestry>}..${NEW_SHA}"
lock_out="$(deploy_lock_check "$NEW_SHA" "${TASKLOOP_DISPUTES:-$HOME/taskloop/disputes}" \
  "${REJECTED_COMMITS_LIB:-$HOME/taskloop/lib/rejected-commits.sh}" "$APP_DIR" "$lock_base")" || lock_rc=$?
if [ "${DEPLOY_LOCK_BYPASS:-}" = "1" ] && [ "$lock_rc" -ne 0 ]; then
  echo "[deploy] WARNING: DEPLOY_LOCK_BYPASS=1 set, ignoring deploy lock result rc=${lock_rc}" >&2
  lock_rc=0
fi
case "$lock_rc" in
  0) ;;
  2)
    lock_sha="${lock_out%%$'\t'*}"
    lock_ruling="${lock_out#*$'\t'}"
    echo "[deploy] ABORT: held REJECTED commit ${lock_sha} (${lock_ruling}) in range" >&2
    deploy_alert "[apibase] 🔴 deploy sha-${NEW_SHA} ABORTED: held REJECTED commit ${lock_sha} (${lock_ruling}) in range" "deploy lock"
    exit 1
    ;;
  *)
    echo "[deploy] ABORT: rejected-commits lib unreadable" >&2
    deploy_alert "[apibase] 🔴 deploy sha-${NEW_SHA} ABORTED: rejected-commits lib unreadable (rc=${lock_rc})" "deploy lock"
    exit 1
    ;;
esac

# T-9951: refuse to start on a full disk. 2026-12-14 a deploy restarted production on a host at
# 99-100 percent and the rollback could not come up either. Nothing is pulled, checked out or
# restarted before this point, so an abort here needs no rollback. Lib read from NEW_SHA like the lock lib.
preflight_lib_src="$(git show "${NEW_SHA}:scripts/lib/deploy-preflight.sh")" || {
  echo "[deploy] ABORT: scripts/lib/deploy-preflight.sh missing in sha-${NEW_SHA}" >&2
  deploy_alert "[apibase] 🔴 deploy sha-${NEW_SHA} ABORTED: deploy-preflight lib missing in commit" "deploy preflight"
  exit 1
}
eval "$preflight_lib_src"
preflight_rc=0
preflight_line="$(deploy_preflight_disk /)" || preflight_rc=$?
if [ "$preflight_rc" -ne 0 ]; then
  echo "[deploy] ABORT: ${preflight_line}" >&2
  deploy_alert "[apibase] 🔴 deploy sha-${NEW_SHA} ABORTED: ${preflight_line}" "deploy preflight"
  exit 1
fi

git checkout --detach "$NEW_SHA"

# T-0362: pre-flight nginx -t on the new tree. Nothing is pulled or restarted yet, so aborting
# here touches no container; the tree goes back to the last good SHA (same reasoning as rollback).
if ! bash "$APP_DIR/scripts/check-nginx-conf.sh"; then
  echo "[deploy] ABORT: nginx -t failed for sha-${NEW_SHA}"
  deploy_alert "[apibase] 🔴 deploy sha-${NEW_SHA} ABORTED: nginx -t failed on nginx/nginx.conf" "nginx -t"
  git checkout --detach "$(cat "$LAST_GOOD_FILE")" 2>/dev/null || true
  exit 1
fi

# T-0680: bring the host tree's node_modules + Prisma client in step with this commit's lockfile and
# schema, verified with one host script. Still nothing pulled or restarted, so abort = no container touched.
host_deps_src="$(git show "${NEW_SHA}:scripts/lib/host-deps.sh")" || {
  echo "[deploy] ABORT: scripts/lib/host-deps.sh missing in sha-${NEW_SHA}" >&2
  deploy_alert "[apibase] 🔴 deploy sha-${NEW_SHA} ABORTED: host-deps lib missing in commit" "host deps"
  git checkout --detach "$(cat "$LAST_GOOD_FILE")" 2>/dev/null || true
  exit 1
}
eval "$host_deps_src"
hd_err="$(mktemp)"
if ! host_deps_sync "$APP_DIR" 2>"$hd_err"; then
  hd_last="$(tail -n 1 "$hd_err")"
  cat "$hd_err" >&2
  rm -f "$hd_err"
  echo "[deploy] ABORT: host deps sync failed for sha-${NEW_SHA}" >&2
  deploy_alert "[apibase] 🔴 deploy sha-${NEW_SHA} ABORTED: host deps sync failed (${hd_last})" "host deps"
  git checkout --detach "$(cat "$LAST_GOOD_FILE")" 2>/dev/null || true
  exit 1
fi
rm -f "$hd_err"

# ---------------------------------------------------------------------------
# Pull new images from GHCR
# ---------------------------------------------------------------------------
export IMAGE_TAG="sha-${NEW_SHA}"
echo "[deploy] Pulling images: IMAGE_TAG=${IMAGE_TAG}"
if $COMPOSE_CMD pull api worker outbox-worker 2>/dev/null; then
  # Keep the local :latest equal to what is deployed, so a bare `up -d` cannot roll back.
  docker tag "ghcr.io/whiteknightonhorse/apibase:${IMAGE_TAG}" "ghcr.io/whiteknightonhorse/apibase:latest"
else
  echo "[deploy] GHCR pull failed, building locally"
  docker build -t "ghcr.io/whiteknightonhorse/apibase:${IMAGE_TAG}" -f docker/Dockerfile .
  docker tag "ghcr.io/whiteknightonhorse/apibase:${IMAGE_TAG}" "ghcr.io/whiteknightonhorse/apibase:latest"
fi

# ---------------------------------------------------------------------------
# Restart application containers (5-10s downtime — Phase 1)
# ---------------------------------------------------------------------------
echo "[deploy] Restarting application containers"
$COMPOSE_CMD up -d api worker outbox-worker

# Restart nginx: refreshes its cached DNS for the recreated API container,
# AND loads this commit's nginx.conf -- now guaranteed to match the images
# just started, thanks to the checkout step above. Static assets are
# deliberately NOT switched yet -- see the static-asset section below.
$COMPOSE_CMD restart nginx

# ---------------------------------------------------------------------------
# Wait for readiness
# ---------------------------------------------------------------------------
wait_ready() {
  local elapsed=0
  while [ "$elapsed" -lt "$READINESS_TIMEOUT" ]; do
    if curl -sf "${HEALTH_URL}/health/ready" > /dev/null 2>&1; then
      return 0
    fi
    sleep "$READINESS_INTERVAL"
    elapsed=$((elapsed + READINESS_INTERVAL))
  done
  return 1
}

echo "[deploy] Waiting for health/ready (timeout: ${READINESS_TIMEOUT}s)"
READY=false
if wait_ready; then
  READY=true
else
  echo "[deploy] ERROR: health/ready not responding after ${READINESS_TIMEOUT}s"
  # Fall through to rollback
fi

# ---------------------------------------------------------------------------
# Smoke test
# ---------------------------------------------------------------------------
echo "[deploy] Running smoke tests"
SMOKE_OK=false
if [ "$READY" = "true" ] && API_URL="${HEALTH_URL}" ./scripts/smoke-test.sh; then
  SMOKE_OK=true
fi

if [ "$SMOKE_OK" = "true" ]; then
  # -------------------------------------------------------------------------
  # F2: switch static assets AFTER the smoke test passes, via a versioned
  # release dir + atomic symlink swap -- not live the instant `git checkout`
  # touched the (formerly) bind-mounted ./static directory. Rollback below
  # reverts this symlink too, so a bad release can never leave images and
  # static assets split across two different versions.
  # -------------------------------------------------------------------------
  echo "[deploy] Switching static assets to sha-${NEW_SHA}"
  mkdir -p "$STATIC_RELEASES_DIR"
  rm -rf "${STATIC_RELEASES_DIR:?}/${NEW_SHA}"
  cp -a "${APP_DIR}/static" "${STATIC_RELEASES_DIR}/${NEW_SHA}"
  touch "${STATIC_RELEASES_DIR}/${NEW_SHA}" # guarantee a fresh mtime for the retention sort below,
                                             # independent of `cp -a` preserving the source tree's
                                             # own timestamps
  ln -sfn "${STATIC_RELEASES_DIR}/${NEW_SHA}" "${STATIC_LINK}.tmp"
  mv -Tf "${STATIC_LINK}.tmp" "$STATIC_LINK"

  # Retention: keep the last 10 static releases. Without this, static-releases/ grows by one
  # full copy of static/ (~14MB today) per deploy forever -- the exact "partition never
  # dropped" shape F1 fixed for the DB, just relocated to disk-backed static assets instead.
  # 10 is generous rollback headroom; this is disk hygiene, not a security boundary.
  ls -t "$STATIC_RELEASES_DIR" 2>/dev/null | tail -n +11 | while IFS= read -r old_sha; do
    rm -rf "${STATIC_RELEASES_DIR:?}/${old_sha}"
  done

  # docker-compose.yml mounts ./static-current (a symlink). Docker resolves a
  # bind-mount source's symlink ONCE, at container-create time -- swapping
  # the symlink target alone does not move an already-running container's
  # mount. force-recreate so nginx actually picks up the new release.
  $COMPOSE_CMD up -d --force-recreate nginx

  if wait_ready; then
    echo "${NEW_SHA}" > "$LAST_GOOD_FILE"
    echo "[deploy] SUCCESS: sha-${NEW_SHA} deployed and verified (images + nginx.conf + static)"
    exit 0
  fi
  echo "[deploy] ERROR: nginx did not come back ready after the static-asset switch"
fi

# ---------------------------------------------------------------------------
# Rollback on failure
# ---------------------------------------------------------------------------
if [ -f "$LAST_GOOD_FILE" ]; then
  PREV_SHA=$(cat "$LAST_GOOD_FILE")
  echo "[deploy] FAIL: rolling back to sha-${PREV_SHA}"
  export IMAGE_TAG="sha-${PREV_SHA}"
  $COMPOSE_CMD pull api worker outbox-worker 2>/dev/null || true
  $COMPOSE_CMD up -d api worker outbox-worker

  # Roll nginx.conf back too -- checkout is cheap and this working tree is
  # guaranteed clean (checked above), so there is nothing to lose. Without
  # this, a rollback restores only the images and leaves nginx.conf on the
  # failed release: the exact "two versions running as one" this whole fix
  # exists to prevent, just relocated to the rollback path instead.
  git checkout --detach "$PREV_SHA" 2>/dev/null \
    || echo "[deploy] WARN: could not checkout sha-${PREV_SHA} -- nginx.conf may still be on the failed release"

  # T-0680: the previous commit may carry a different lockfile/schema; best effort, result logged.
  if host_deps_sync "$APP_DIR"; then
    echo "[deploy] rollback host deps ok"
  else
    echo "[deploy] WARN: rollback host deps sync failed"
  fi

  # Roll the static-asset symlink back with it. A pre-F2 deploy never
  # captured a versioned release dir, so an older PREV_SHA may have none --
  # best effort, disclosed rather than silently left on the failed release.
  if [ -d "${STATIC_RELEASES_DIR}/${PREV_SHA}" ]; then
    ln -sfn "${STATIC_RELEASES_DIR}/${PREV_SHA}" "${STATIC_LINK}.tmp"
    mv -Tf "${STATIC_LINK}.tmp" "$STATIC_LINK"
  else
    echo "[deploy] WARN: no versioned static release for sha-${PREV_SHA} (pre-dates this mechanism) -- static-current left as-is"
  fi

  $COMPOSE_CMD up -d --force-recreate nginx

  # Wait for rollback readiness
  if wait_ready; then
    echo "[deploy] Rollback to sha-${PREV_SHA} ready"
  else
    echo "[deploy] ERROR: rollback did not become ready either"
  fi
else
  echo "[deploy] FAIL: no previous SHA to rollback to"
fi

exit 1
