#!/usr/bin/env bash
# sync-counts.sh — propagate the LIVE healthy tool/provider counts to EVERY public surface.
# Source of truth: DB tools WHERE status != 'unavailable' (== what the live MCP /api/v1/tools
# and tools/list actually serve — see src/services/tool-registry.service.ts).
# Idempotent + safe: only rewrites known catalog-count phrases.
# MANDATORY after every onboarding batch (onboard-provider skill Step 12/12.5 + orchestra push-batch).
# A-11 (2026-08-24): added ai.txt "Tools: N across" phrasing, api-catalog title counts, and
# server-card.json regeneration to this gate. The final verification is now fatal (exit 1) —
# a stale count that survives the rewrite pass must fail the build, not print a warning nobody reads.
# C-02 (2026-08-24): added --check mode. Default (no flag) is the cron self-heal behavior —
# rewrite every surface, then verify. `--check` is read-only: no file is written (no sed, no
# gen-card.ts regen, no GitHub About edit), it only compares current on-disk surfaces against a
# baseline and fails (exit 1) on any drift. Gates/CI must use --check — self-heal mode always
# exits 0 by construction (it fixes drift before verifying it), so it can never catch a regression.
# T-05 (2026-09-04, ruling-1): --check used to treat a fresh live-DB query as the baseline for
# internal-consistency (do all surfaces agree with each other) AND compare it byte-exact — but
# AP-8 now demotes providers continuously (every ~10min tick), so the live count moves dozens of
# times a day while the committed surfaces (updated once by self-heal) always trail it by some
# amount. A byte-exact check against a constantly moving target turns "surfaces agree with what
# we committed" (a real bug) and "the DB moved since we last synced" (expected lag, not a bug)
# into the same red X. Split in two: internal consistency is checked against the COMMITTED
# baseline (mcp.json's own tools_count/providers_count — what self-heal itself just wrote),
# exact as before; freshness (that baseline vs. the live DB right now) is checked separately with
# a tolerance, so a few AP-8 demotions between self-heal runs don't fail the gate, but a "94 vs
# 1316" class drift (the actual bug this gate was built to catch, T-30) still does.
FRESHNESS_TOLERANCE_PCT=3
set -euo pipefail
ROOT="${ROOT:-/home/apibase/apibase}"; cd "$ROOT"

CHECK=0
NO_FETCH=0
for a in "$@"; do
  [ "$a" = "--check" ] && CHECK=1
  [ "$a" = "--no-fetch" ] && NO_FETCH=1
done

# T-75 (2026-09-03, Fable ruling): self-heal (no --check) writes TRACKED files. The deploy
# tree (/home/apibase/apibase) belongs to deploy.sh alone (F2 dirty-tree gate) -- a write here
# is exactly what dirtied it every 05:00 and aborted the next deploy. --check stays read-only
# and is still required to work in the deploy tree (CI's static-counts-drift job runs there).
# Self-heal now runs from the fleet worktree via scripts/sync-counts-cron.sh, which commits
# and pushes through the normal gated path -- same shape as .husky/pre-push's own refusal.
# T-SITE-A: release tag for the footer BUILD label (both modes).
# T-0539: the label follows package.json "version" (the tag is cut from it after merge), not the last tag.
TAG="v$(node -p "require('./package.json').version" 2>/dev/null || true)"
if ! printf '%s' "$TAG" | grep -qE '^v[0-9]+\.[0-9]+\.[0-9]+$'; then
  echo "sync-counts: package.json has no x.y.z version"; exit 1
fi
BUILD_LINK="<a href=\"https://github.com/whiteknightonhorse/APIbase/releases/tag/${TAG}\">${TAG}</a>"

if [ "$CHECK" != "1" ] && [ "$(git rev-parse --show-toplevel 2>/dev/null)" = "/home/apibase/apibase" ]; then
  echo "BLOCKED: sync-counts.sh self-heal (no --check) refused in the deploy tree (/home/apibase/apibase)." >&2
  echo "         It writes tracked files there and dirties F2's gate, aborting the next deploy." >&2
  echo "         Run it from the fleet worktree instead: scripts/sync-counts-cron.sh (commits + pushes)." >&2
  echo "         --check is still fine here (read-only) -- CI's static-counts-drift job depends on that." >&2
  exit 1
fi

CATALOG="static/.well-known/api-catalog"
CHANGED=0
# T-0864: server.json's versions come from package.json and packages/mcp-client/package.json (never by hand).
if [ "$CHECK" != "1" ]; then
  bash scripts/registry-version-check.sh --write . || { echo "sync-counts: server.json version write FAILED"; exit 1; }
fi
if [ "$CHECK" = "1" ]; then
  # Internal-consistency baseline = what self-heal itself last committed (mcp.json's own
  # tools_count/providers_count), NOT a fresh query -- see the FRESHNESS_TOLERANCE_PCT comment
  # near the top of this file for why. Every STALE_* check below now compares surfaces against
  # THIS baseline, exactly as before (still byte-exact, still fatal).
  BASELINE="$(python3 -c "
import json
d = json.load(open('static/.well-known/mcp.json'))
# T-0332: tools_count is the DB-backed set MCP registers; shop.* tools are reported
# separately as shop_tools_count, so no subtraction is needed.
t = d.get('tools_count')
p = d.get('providers_count', d.get('providers'))
print('%s %s' % (t, p))
" 2>/dev/null || true)"
  TOOLS=$(echo "$BASELINE" | awk '{print $1}'); PROV=$(echo "$BASELINE" | awk '{print $2}')
  case "$TOOLS" in ''|*[!0-9]*) TOOLS="" ;; esac
  case "$PROV" in ''|*[!0-9]*) PROV="" ;; esac
  [ -n "$TOOLS" ] && [ -n "$PROV" ] \
    || { echo "sync-counts: --check could not read tools_count/providers_count from static/.well-known/mcp.json"; exit 1; }
  echo "sync-counts: --check baseline (static/.well-known/mcp.json, last self-heal) = $TOOLS tools / $PROV providers"

  # Freshness: baseline vs. the live DB right now, with a tolerance -- AP-8 demotes providers
  # continuously between self-heal runs, so SOME drift is expected and must not fail the gate;
  # a "94 vs 1316" class drift (T-30, the bug this gate exists to catch) still must.
  LIVE_COUNTS=$(docker exec apibase-postgres-1 psql -U apibase -d apibase -tAc \
    "select count(*)||' '||count(distinct provider) from tools where status != 'unavailable'")
  LIVE_TOOLS=$(echo "$LIVE_COUNTS" | awk '{print $1}'); LIVE_PROV=$(echo "$LIVE_COUNTS" | awk '{print $2}')
  [ -n "$LIVE_TOOLS" ] && [ -n "$LIVE_PROV" ] || { echo "sync-counts: --check failed to read live DB counts"; exit 1; }
  echo "sync-counts: --check live DB right now = $LIVE_TOOLS tools / $LIVE_PROV providers"

  # Symmetric percent drift in tenths of a percent (integer arithmetic -- bash has no floats):
  # |live-baseline| / baseline * 1000, compared against FRESHNESS_TOLERANCE_PCT*10.
  TOOLS_DIFF=$(( LIVE_TOOLS>TOOLS ? LIVE_TOOLS-TOOLS : TOOLS-LIVE_TOOLS ))
  PROV_DIFF=$(( LIVE_PROV>PROV ? LIVE_PROV-PROV : PROV-LIVE_PROV ))
  TOOLS_DIFF_PCT_X10=$(( TOOLS > 0 ? (TOOLS_DIFF * 1000) / TOOLS : 1000 ))
  PROV_DIFF_PCT_X10=$(( PROV > 0 ? (PROV_DIFF * 1000) / PROV : 1000 ))
  TOLERANCE_X10=$(( FRESHNESS_TOLERANCE_PCT * 10 ))
  FRESH_FAIL=0
  if [ "$TOOLS_DIFF_PCT_X10" -gt "$TOLERANCE_X10" ]; then
    echo "sync-counts: FRESHNESS FAIL -- tools baseline $TOOLS vs live $LIVE_TOOLS is $((TOOLS_DIFF_PCT_X10/10)).$((TOOLS_DIFF_PCT_X10%10))% off, tolerance ${FRESHNESS_TOLERANCE_PCT}%"
    FRESH_FAIL=1
  fi
  if [ "$PROV_DIFF_PCT_X10" -gt "$TOLERANCE_X10" ]; then
    echo "sync-counts: FRESHNESS FAIL -- providers baseline $PROV vs live $LIVE_PROV is $((PROV_DIFF_PCT_X10/10)).$((PROV_DIFF_PCT_X10%10))% off, tolerance ${FRESHNESS_TOLERANCE_PCT}%"
    FRESH_FAIL=1
  fi
  if [ "$FRESH_FAIL" = "1" ]; then
    echo "sync-counts: run self-heal (scripts/sync-counts-cron.sh) to catch up; if this keeps failing right after a self-heal run, that's the real T-30-class bug this gate exists to catch"
    exit 1
  fi
  echo "sync-counts: --check freshness OK (within ${FRESHNESS_TOLERANCE_PCT}% of live)"
  echo "sync-counts: --check mode — read-only, no file will be written"

  # ZZ-03-06 attempt-3 (Fable REJECT, disputes/zz-03-apibase-design.q-7.ruling-1.md item 6):
  # gen-discovery.ts/generate-openapi.ts --check do a byte-for-byte compare of every generated
  # surface against a freshly rebuilt candidate (dates masked the same way self-heal's own
  # idempotent write already does) instead of grepping 3-4 named fields -- this is what makes
  # `sed 's/\b1380\b/999/g'` on agent-skills/index.json's or ai-capabilities.json's free-text
  # description, or agent.json's description, show up as drift instead of staying invisible.
  #
  # Rebuilt from scripts/discovery-snapshot.tsv (tracked, committed by self-heal in the SAME
  # commit as the files it fed) -- NOT a fresh live DB query. A fresh query would make this
  # gate red between every self-heal run for free: AP-8 demotes/promotes providers continuously
  # (T-05, 2026-09-04, ruling-1), so live counts always drift a little from what was last
  # committed, and that drift is legitimate lag, not tampering -- exactly the false positive T-05
  # already fixed once for the aggregate count and that a live-query byte-diff would reintroduce
  # for the other seven surfaces (confirmed while building this: --check against a live snapshot
  # flagged all seven files as "drifted" simply because live had moved from 1380 to 1387 tools
  # since the last self-heal, with nothing actually wrong). Diffing against the SAME frozen input
  # the current commit was generated from means 0 drift whenever nothing was hand-edited, and
  # real drift whenever it was -- freshness (whether a new self-heal is now due) stays the
  # separate check above, unchanged. No DB/.env access needed for this part of --check at all.
  # `VAR=$(cmd)` with a failing cmd trips `set -e` on THIS line, before `GEN_..._RC=$?` below it
  # ever runs -- same `&&`/`||` idiom sync-counts-cron.sh:231 already uses for the same reason.
  # (gen-discovery.ts --check itself runs in BOTH modes, at the final verification below.)
  GEN_OPENAPI_CHECK_OUT="$(SYNC_COUNTS_SNAPSHOT="scripts/discovery-snapshot.tsv" npx tsx scripts/generate-openapi.ts --check 2>&1)" \
    && GEN_OPENAPI_CHECK_RC=0 || GEN_OPENAPI_CHECK_RC=$?
  # T-0543: static/.well-known/site-facts.json byte-compare (no DB, no network).
  GEN_SITE_FACTS_CHECK_OUT="$(npx tsx scripts/gen-site-facts.ts --check 2>&1)" \
    && GEN_SITE_FACTS_CHECK_RC=0 || GEN_SITE_FACTS_CHECK_RC=$?
else
  # Self-heal: one atomic point-in-time snapshot of every active tool_id+provider, not just an
  # aggregate count. T-05 (2026-09-04, ruling-1): gen-card.ts/gen-catalog-page.ts used to run
  # their OWN separate DB queries after this one -- three queries, three chances to see a
  # DIFFERENT slice of `tools` if AP-8 writes mid-run (confirmed live: this query returned
  # 1352/384, gen-card.ts's own query returned 1344, gen-catalog-page.ts's returned 1340/381 --
  # all three from ONE run, six seconds apart, while AP-8 was mid-tick demoting providers).
  # Every consumer of this run now reads the SAME frozen set via SYNC_COUNTS_SNAPSHOT.
  SNAPSHOT="$(mktemp /tmp/sync-counts-snapshot.XXXXXX)"
  trap 'rm -f "$SNAPSHOT"' EXIT
  docker exec apibase-postgres-1 psql -U apibase -d apibase -tAc \
    "select tool_id||E'\t'||provider||E'\t'||price_usd::float8 from tools where status != 'unavailable' order by tool_id" > "$SNAPSHOT"
  TOOLS=$(wc -l < "$SNAPSHOT" | tr -d ' ')
  PROV=$(cut -f2 "$SNAPSHOT" | sort -u | wc -l | tr -d ' ')
  [ -n "$TOOLS" ] && [ "$TOOLS" != "0" ] && [ -n "$PROV" ] && [ "$PROV" != "0" ] \
    || { echo "sync-counts: failed to read counts"; exit 1; }
  export SYNC_COUNTS_SNAPSHOT="$SNAPSHOT"
  echo "sync-counts: live active (status != unavailable) = $TOOLS tools / $PROV providers (snapshot $SNAPSHOT)"

  # ZZ-03-06 attempt-3: persist this exact frozen tool_id/provider set to a TRACKED path,
  # committed alongside the seven discovery surfaces + openapi.json it feeds -- this is what lets
  # --check rebuild a byte-for-byte candidate from the SAME input the current commit used,
  # instead of a fresh live query that would always show drift by the time the next self-heal
  # runs (see the long comment on --check's own invocation of this, above). Idempotent: byte-
  # identical to what's already committed whenever the active tool_id/provider set hasn't
  # actually changed, so a no-op run touches 0 bytes here just like every other generated file.
  DISCOVERY_SNAPSHOT_TRACKED="scripts/discovery-snapshot.tsv"
  b=$(md5sum "$DISCOVERY_SNAPSHOT_TRACKED" 2>/dev/null | cut -d" " -f1 || echo "")
  cp "$SNAPSHOT" "$DISCOVERY_SNAPSHOT_TRACKED"
  [ "$(md5sum "$DISCOVERY_SNAPSHOT_TRACKED" | cut -d" " -f1)" != "$b" ] \
    && { echo "  updated $DISCOVERY_SNAPSHOT_TRACKED"; CHANGED=$((CHANGED+1)); }

  for f in static/index.html static/terms.html static/frameworks.html static/contact.html \
           static/privacy.html static/dashboard.html static/pricing.html static/connect.html \
           static/why.html static/why.md static/flight-search-intent.html \
           static/image-generation-intent.html static/company-research-intent.html \
           static/llms.txt static/ai.txt static/index.md README.md; do
    [ -f "$f" ] || continue
    b=$(md5sum "$f" | cut -d" " -f1)
    sed -i -E "s/[0-9]{3,}\+?( [A-Za-z]+)? tools/${TOOLS}\1 tools/g; s/[0-9]{3,}\+?( [A-Za-z]+)? providers/${PROV}\1 providers/g; s/Tools: [0-9]{3,} across/Tools: ${TOOLS} across/g" "$f"
    [ "$(md5sum "$f" | cut -d" " -f1)" != "$b" ] && { echo "  updated $f"; CHANGED=$((CHANGED+1)); }
  done

  # F3.1 (2026-09-01): the header sys-monitor bar on contact.html/privacy.html writes the
  # count as a bare number in its own <strong> tag ("PRV:</span><strong>46</strong>"), with no
  # "tools"/"providers" word adjacent for the loop above to match — found stale at 46/203 while
  # DB truth was already 373/1316 (in this loop's OWN file list the whole time, silently never
  # touched by it). One extra targeted pattern, scoped to exactly this markup shape.
  # F6 (2026-09-02): index.html has the IDENTICAL bare-<strong> markup shape and was found
  # stale at 243/833 (live DB already 373/1316) while sitting in the FIRST loop's file list the
  # whole time — same defect class, this file just wasn't added to THIS loop when it was fixed
  # for contact/privacy. sync-counts.sh --check never caught it because its own generic STALE
  # regex (line ~111) also requires an adjacent "tools"/"providers" word this markup lacks.
  # Added here so it can never drift silently again.
  for f in static/index.html static/contact.html static/privacy.html static/terms.html static/policy-moderation.html; do
    [ -f "$f" ] || continue
    b=$(md5sum "$f" | cut -d" " -f1)
    sed -i -E "s/PRV:<\/span><strong>[0-9]+<\/strong>/PRV:<\/span><strong>${PROV}<\/strong>/; s/TOOLS:<\/span><strong>[0-9]+<\/strong>/TOOLS:<\/span><strong>${TOOLS}<\/strong>/" "$f"
    [ "$(md5sum "$f" | cut -d" " -f1)" != "$b" ] && { echo "  updated $f (sys-monitor bar)"; CHANGED=$((CHANGED+1)); }
  done

  # F6 (2026-09-02): a THIRD stale shape, found live on index.html's own footer this same pass
  # — 'TOOLS: N' (uppercase label, number AFTER a colon, no adjacent lowercase 'tools' word) —
  # distinct from both patterns above. Scoped to the literal 'TOOLS: ' label so it can't touch
  # unrelated 'PRICE:'/'PID:' fields on the same line.
  for f in static/index.html static/contact.html static/privacy.html static/dashboard.html; do
    [ -f "$f" ] || continue
    b=$(md5sum "$f" | cut -d" " -f1)
    sed -i -E "s/TOOLS: [0-9]+</TOOLS: ${TOOLS}</g" "$f"
    [ "$(md5sum "$f" | cut -d" " -f1)" != "$b" ] && { echo "  updated $f (footer TOOLS: N)"; CHANGED=$((CHANGED+1)); }
  done

  # T-SITE-A: the footer BUILD label is the package.json version (T-0539), linked to its GitHub release.
  for f in static/index.html static/dashboard.html; do
    [ -f "$f" ] || continue
    b=$(md5sum "$f" | cut -d" " -f1)
    sed -i -E "s#BUILD: (<a [^>]*>)?v[0-9][^<| ]*(</a>)?#BUILD: ${BUILD_LINK}#g" "$f"
    [ "$(md5sum "$f" | cut -d" " -f1)" != "$b" ] && { echo "  updated $f (footer BUILD)"; CHANGED=$((CHANGED+1)); }
  done

  # api-catalog (RFC 9727 linkset, no file extension so not caught by the glob above) has two
  # hand-written prose titles that reference the tool count in a phrasing the generic patterns
  # above don't match ("N tool endpoints" / "N tool definitions").
  if [ -f "$CATALOG" ]; then
    b=$(md5sum "$CATALOG" | cut -d" " -f1)
    sed -i -E "s/[0-9]{3,} tool endpoints/${TOOLS} tool endpoints/g; s/[0-9]{3,} tool definitions/${TOOLS} tool definitions/g" "$CATALOG"
    [ "$(md5sum "$CATALOG" | cut -d" " -f1)" != "$b" ] && { echo "  updated $CATALOG"; CHANGED=$((CHANGED+1)); }
  fi

  # F-EXT (2026-09-02): README's "N real-world API tools" / "N external API tools"
  # phrasings sat stale (789 / 600+ against live 1316) because the main loop's generic
  # pattern above only tolerates ONE intervening word ("[0-9]+ WORD tools"); both of these
  # have TWO ("real-world API" / "external API") and silently never matched. Confirmed by
  # reading the actual prose, not assumed: both were genuinely the same total-tool-count
  # claim, not a distinct metric (an earlier comment on this file guessed otherwise --
  # wrong, corrected below). Scoped to these two exact phrasings, not a blanket widen of
  # the generic pattern, to avoid it start matching unrelated multi-word prose elsewhere.
  if [ -f README.md ]; then
    b=$(md5sum README.md | cut -d" " -f1)
    sed -i -E "s/[0-9]{2,4}\+? real-world API tools/${TOOLS} real-world API tools/g; s/[0-9]{2,4}\+? external API tools/${TOOLS} external API tools/g" README.md
    [ "$(md5sum README.md | cut -d" " -f1)" != "$b" ] && { echo "  updated README.md (real-world/external API tools phrasing)"; CHANGED=$((CHANGED+1)); }
  fi

  # gen-sitemap.sh -- static/sitemap.xml is generated from the actual served static
  # surface (static/*.html + static/.well-known/**), never hand-edited. Regenerated here
  # so a newly shipped page enters the sitemap on the same day it ships, not months later.
  b=$(md5sum static/sitemap.xml 2>/dev/null | cut -d" " -f1 || echo "")
  bash scripts/gen-sitemap.sh > /tmp/gen-sitemap.out 2>&1 \
    || { echo "sync-counts: gen-sitemap.sh FAILED"; cat /tmp/gen-sitemap.out; exit 1; }
  [ "$(md5sum static/sitemap.xml | cut -d" " -f1)" != "$b" ] && { echo "  updated static/sitemap.xml"; CHANGED=$((CHANGED+1)); }

  # server-card.json is generated (scripts/gen-card.ts), never hand-edited. Regenerate it here so
  # it can never drift from the same DB truth as the text surfaces above.
  PG_IP=$(docker inspect apibase-postgres-1 2>/dev/null | python3 -c "import sys,json; c=json.load(sys.stdin)[0]; print(list(c['NetworkSettings']['Networks'].values())[0]['IPAddress'])")
  declare -A MD5_BEFORE_DISCOVERY
  if [ -n "$PG_IP" ]; then
    b=$(md5sum static/.well-known/mcp/server-card.json 2>/dev/null | cut -d" " -f1 || echo "")
    DATABASE_URL="postgresql://apibase:$(grep -m1 '^POSTGRES_PASSWORD=' .env | cut -d= -f2-)@${PG_IP}:5432/apibase?schema=public" \
      npx tsx scripts/gen-card.ts > /tmp/gen-card.out 2>&1 \
      || { echo "sync-counts: gen-card.ts FAILED"; cat /tmp/gen-card.out; exit 1; }
    [ "$(md5sum static/.well-known/mcp/server-card.json | cut -d" " -f1)" != "$b" ] && { echo "  updated static/.well-known/mcp/server-card.json"; CHANGED=$((CHANGED+1)); }

    # static/catalog.html (F3.1, 2026-09-01) — same reasoning as server-card.json: a hand-typed
    # provider list would drift the moment onboarding changes the roster. Regenerated wholesale
    # from the same DB truth, not sed-patched.
    b=$(md5sum static/catalog.html 2>/dev/null | cut -d" " -f1 || echo "")
    DATABASE_URL="postgresql://apibase:$(grep -m1 '^POSTGRES_PASSWORD=' .env | cut -d= -f2-)@${PG_IP}:5432/apibase?schema=public" \
      npx tsx scripts/gen-catalog-page.ts > /tmp/gen-catalog-page.out 2>&1 \
      || { echo "sync-counts: gen-catalog-page.ts FAILED"; cat /tmp/gen-catalog-page.out; exit 1; }
    [ "$(md5sum static/catalog.html | cut -d" " -f1)" != "$b" ] && { echo "  updated static/catalog.html"; CHANGED=$((CHANGED+1)); }

    # ZZ-03-06 (zz-03 Q7 ruling-1): scripts/gen-discovery.ts is now the ONLY writer of
    # mcp.json, agent.json, ai-capabilities.json, ucp, acp.json, agent-skills/index.json,
    # agent-skills/discover-tools.md — replaces the old inline python mcp.json sed/patch
    # block that lived here (this was exactly the mechanism that let ai-capabilities.json,
    # agent.json, ucp, acp.json, agent-skills/* drift for 5+ months: nothing ever wrote them
    # at all, this gate only ever touched mcp.json). All seven are now generated wholesale
    # from the same TOOL_DEFINITIONS ∩ active-DB-snapshot intersection gen-card.ts uses, via
    # the same SYNC_COUNTS_SNAPSHOT so every generator in this run agrees exactly. Idempotent
    # (see gen-discovery.ts's writeJsonIfChanged/writeTextIfChanged) -- a run with 0 real drift
    # touches 0 bytes of these seven files, no daily date-churn commits.
    for f in static/.well-known/mcp.json static/.well-known/agent.json \
             static/.well-known/ai-capabilities.json static/.well-known/ucp \
             static/.well-known/acp.json static/.well-known/agent-skills/index.json \
             static/.well-known/agent-skills/discover-tools.md; do
      [ -f "$f" ] && MD5_BEFORE_DISCOVERY["$f"]=$(md5sum "$f" | cut -d" " -f1)
    done
    # T-INT-19: the mcp.json `integrator` block is built from the INTEGRATOR_*/MPP switches; the
    # cron has no app env, so take each from the process env first, then .env (same file
    # the DATABASE_URL line below already reads), never a hardcoded default here.
    for _k in INTEGRATOR_FEE_ENABLED INTEGRATOR_FEE_BPS INTEGRATOR_FEE_MIN_USD INTEGRATOR_MIN_ORDER_USD \
              INTEGRATOR_BASE_ORDERS_ENABLED MPP_ENABLED SANDBOX_STATUS; do
      _v="${!_k:-}"
      [ -n "$_v" ] || _v="$(grep -m1 "^${_k}=" .env 2>/dev/null | cut -d= -f2- | tr -d '"' || true)"
      export "$_k=$_v"
    done
    DATABASE_URL="postgresql://apibase:$(grep -m1 '^POSTGRES_PASSWORD=' .env | cut -d= -f2-)@${PG_IP}:5432/apibase?schema=public" \
      npx tsx scripts/gen-discovery.ts > /tmp/gen-discovery.out 2>&1 \
      || { echo "sync-counts: gen-discovery.ts FAILED"; cat /tmp/gen-discovery.out; exit 1; }
    cat /tmp/gen-discovery.out
    SKILLS_INDEX_COUNTED=0
    for f in static/.well-known/mcp.json static/.well-known/agent.json \
             static/.well-known/ai-capabilities.json static/.well-known/ucp \
             static/.well-known/acp.json static/.well-known/agent-skills/index.json \
             static/.well-known/agent-skills/discover-tools.md; do
      [ -f "$f" ] && [ "$(md5sum "$f" | cut -d" " -f1)" != "${MD5_BEFORE_DISCOVERY[$f]:-}" ] \
        && { echo "  updated $f"; CHANGED=$((CHANGED+1))
             if [ "$f" = static/.well-known/agent-skills/index.json ]; then SKILLS_INDEX_COUNTED=1; fi; }
    done

    # generate-openapi.ts (ZZ-03-06): filters TOOL_DEFINITIONS to the same active-DB
    # intersection (fixes the confirmed 52-path surplus, 1436 TOOL_DEFINITIONS vs 1384 live
    # tools) and reads info.version from package.json instead of a hardcoded "1.0.0".
    # Regenerated here so it can never drift from the same DB truth as the other six.
    # T-0187C (disputes/0187-scanner-commerce-x402-mpp-not-detected.ruling-1.md task
    # C): generate-openapi.ts now also writes static/.well-known/openapi-discovery.json
    # (compact root-alias document, flat x-payment-info pricing, size-gated at 900000 B) from the SAME pass over
    # TOOL_DEFINITIONS -- hashed before/after alongside the full doc so drift in
    # either is caught, not just the full one.
    b=$(md5sum static/.well-known/openapi.json 2>/dev/null | cut -d" " -f1 || echo "")
    b_disco=$(md5sum static/.well-known/openapi-discovery.json 2>/dev/null | cut -d" " -f1 || echo "")
    DATABASE_URL="postgresql://apibase:$(grep -m1 '^POSTGRES_PASSWORD=' .env | cut -d= -f2-)@${PG_IP}:5432/apibase?schema=public" \
      npx tsx scripts/generate-openapi.ts > /tmp/generate-openapi.out 2>&1 \
      || { echo "sync-counts: generate-openapi.ts FAILED"; cat /tmp/generate-openapi.out; exit 1; }
    cat /tmp/generate-openapi.out
    [ "$(md5sum static/.well-known/openapi.json | cut -d" " -f1)" != "$b" ] && { echo "  updated static/.well-known/openapi.json"; CHANGED=$((CHANGED+1)); }
    [ "$(md5sum static/.well-known/openapi-discovery.json | cut -d" " -f1)" != "$b_disco" ] && { echo "  updated static/.well-known/openapi-discovery.json"; CHANGED=$((CHANGED+1)); }
  else
    echo "sync-counts: could not resolve postgres container IP"; exit 1
  fi

  # T-INT-19: Integrator sentence + merchants line on the nginx-static surfaces, rendered from
  # the mcp.json baseline just regenerated above (see scripts/integrator-facts.py).
  b1=$(md5sum static/pricing.html | cut -d" " -f1); b2=$(md5sum static/llms.txt | cut -d" " -f1)
  python3 scripts/integrator-facts.py render
  # T-INT-27: categories / price range / provider-integration numbers on index.html, index.md, ai.txt.
  python3 scripts/home-facts.py render
  # T-0543: site-facts.json is derived from the files rewritten above; regenerate it here so the
  # blocking STALE_SITE_FACTS check below reads current facts (the cron also regenerates it, T-0619).
  sf=$(md5sum static/.well-known/site-facts.json 2>/dev/null | cut -d" " -f1 || echo "")
  npx tsx scripts/gen-site-facts.ts > /tmp/gen-site-facts.out 2>&1 \
    || { echo "sync-counts: gen-site-facts.ts FAILED"; cat /tmp/gen-site-facts.out; exit 1; }
  [ "$(md5sum static/.well-known/site-facts.json | cut -d" " -f1)" != "$sf" ] && { echo "  updated static/.well-known/site-facts.json"; CHANGED=$((CHANGED+1)); }
  # T-0687: the {{tiers}} / rate-limit / free-tools tokens (home-facts.py token_values) and the header
  # bars read site-facts.json, which was only just regenerated. Render again so pricing.html and every
  # other rendered page match what the check side below compares (a single pre-site-facts pass left
  # them one generation behind whenever the live count moved).
  python3 scripts/home-facts.py render
  # T-1151: the index is hashed after the last writer of the skill files.
  DATABASE_URL="postgresql://apibase:$(grep -m1 '^POSTGRES_PASSWORD=' .env | cut -d= -f2-)@${PG_IP}:5432/apibase?schema=public" \
    npx tsx scripts/gen-discovery.ts > /tmp/gen-discovery.out 2>&1 \
    || { echo "sync-counts: gen-discovery.ts FAILED"; cat /tmp/gen-discovery.out; exit 1; }
  cat /tmp/gen-discovery.out
  f=static/.well-known/agent-skills/index.json
  if [ "$SKILLS_INDEX_COUNTED" = 0 ] && [ -f "$f" ] && [ "$(md5sum "$f" | cut -d" " -f1)" != "${MD5_BEFORE_DISCOVERY[$f]:-}" ]; then
    echo "  updated $f"; CHANGED=$((CHANGED+1))
  fi
  # T-0697: llms-full.txt embeds the final pricing.md / faq.md etc.; rebuild it after the last render.
  LLMS_TMP="$(mktemp)"
  npx tsx scripts/llms-full.ts > "$LLMS_TMP" 2>&1 \
    || { echo "sync-counts: llms-full.ts FAILED"; cat "$LLMS_TMP"; rm -f "$LLMS_TMP"; exit 1; }
  rm -f "$LLMS_TMP"
  [ "$(md5sum static/pricing.html | cut -d" " -f1)" != "$b1" ] && CHANGED=$((CHANGED+1))
  [ "$(md5sum static/llms.txt | cut -d" " -f1)" != "$b2" ] && CHANGED=$((CHANGED+1))

  # index.html JSON-LD offerCount -- the one numeric field on a hand-maintained page this
  # generic sed loop can't reach (it needs the "tools"/"providers" word adjacent, this doesn't).
  python3 - "$TOOLS" <<'PY'
import re,sys
t=int(sys.argv[1])
ih="static/index.html"
try:
    s=open(ih).read(); s2=re.sub(r'"offerCount":"[0-9]+"', '"offerCount":"%d"'%t, s)
    if s2!=s: open(ih,"w").write(s2); print("  updated index.html JSON-LD offerCount")
except FileNotFoundError: pass
PY

  # GH-1 (docs/03-SPECIFICATION.md §16, ZZ-03-13): GitHub About is a THIRD-PARTY-cached
  # page like npm/Official Registry (see D-2 above) -- POS-1's no-numbers variant, not the
  # numbered README/llms.txt sentence, so a stale count here can never happen again the
  # same way SERVER_INFO's did (M-2). Do not swap this back to the ${TOOLS}/${PROV} form.
  # T-0308 (2026-10-12): the About text also names Integrator (merchant MCP storefronts, v1.7.0), still numberless.
  DESC="One MCP + REST endpoint to APIbase's live tool catalog (counts: https://apibase.pro/llms.txt), plus Integrator: an MCP storefront for any shop, paid by AI agents straight to the merchant wallet. No signup, no subscription, no API key to start — pay per call in USDC (x402 on Base or MPP on Tempo)."
  gh repo edit whiteknightonhorse/APIbase --description "$DESC" >/dev/null 2>&1 && echo "  updated GitHub About" || echo "  (GitHub About skipped)"
fi

# verify zero stale catalog counts remain in text surfaces — fatal, not a printed warning.
# Same shape as the fix-pass regex (one optional intervening word) -- catches the common case;
# README's "N real-world/external API tools" phrasings (two intervening words) have their OWN
# dedicated STALE_README_PROSE check below (2026-09-02 correction: an earlier version of this
# comment guessed "600+ external API tools" was a different metric -- it was not, it was the
# same stale-count defect, confirmed by reading the actual prose).
# T-0173 (2026-09-23, ruling-1 task A): this used to be a FLAT, non-recursive glob
# (static/*.html static/*.txt README.md) -- structurally blind to any .md file (static/index.md,
# a plain markdown mirror of the homepage served via `Accept: text/markdown` content
# negotiation, nginx.conf @homepage_markdown) and to anything one directory deeper
# (static/video/index.html, static/.well-known/**). That blind spot is exactly what let
# static/index.md sit stale at "502 API tools from 158+ providers" and static/video/index.html
# at "409 Tools, 121 Providers" while this check kept reporting 0 drift -- neither file was ever
# in the glob's search path. Recursive over every static/**/*.{html,md,txt} + README.md now,
# with an explicit exempt list below -- each entry must carry a reason, so a real stale surface
# can't quietly join the exempt list without one being written down.
STALE_EXEMPT=(
  # Dated blog post artifact: the counts inside are a historical fact about the catalog's size
  # on the day this was published, not a live claim -- same reasoning already applied to
  # docs/releases/*.md (outside static/, never swept by this glob at all).
  "static/devto-article-1.md"
)
STALE_SCAN_FILES=("README.md")
while IFS= read -r f; do
  skip=0
  for ex in "${STALE_EXEMPT[@]}"; do [ "$f" = "$ex" ] && { skip=1; break; }; done
  [ "$skip" = "0" ] && STALE_SCAN_FILES+=("$f")
done < <(find static -type f \( -name "*.html" -o -name "*.md" -o -name "*.txt" \) | sort)
# T-0173 (attempt-3): -i on both the extraction and the exclusion -- without it this check
# is blind to Title Case headings ("999 Tools Across 30 Categories"), the exact same class of
# gap ruling-2 already found and fixed for STALE_STAGE_COUNT below (slide titles in this repo
# are consistently Title Case, e.g. "13-Stage Request Pipeline").
STALE=$(grep -hioE "[0-9]{3,}\+?( [A-Za-z]+)? (tools|providers)" "${STALE_SCAN_FILES[@]}" 2>/dev/null \
  | grep -viE "^${TOOLS} tools$|^${PROV} (upstream )?providers$|^${TOOLS} [A-Za-z]+ tools$" | sort -u || true)
# Dedicated checks for the three surfaces this task added but whose phrasing the generic
# "<N> tools"/"<N> providers" pattern above cannot see: ai.txt's "Tools: N across" prose,
# api-catalog's two prose titles, and server-card.json's actual array length.
STALE_AI_TXT=$(grep -oE "Tools: [0-9]{3,} across" static/ai.txt 2>/dev/null | grep -v "^Tools: ${TOOLS} across$" || true)
STALE_CATALOG=$(grep -hoE "[0-9]{3,} tool (endpoints|definitions)" "$CATALOG" 2>/dev/null \
  | grep -v "^${TOOLS} tool " | sort -u || true)
STALE_README_PROSE=$(grep -oE "[0-9]{2,4}\+? real-world API tools|[0-9]{2,4}\+? external API tools" README.md 2>/dev/null \
  | grep -vE "^${TOOLS} real-world API tools$|^${TOOLS} external API tools$" || true)
# Q3 (Fable ruling, T-30 dispute q-1, 2026-09-02): a negative check instead of another
# precise per-phrase regex -- README.md must not carry ANY digit+tool/provider/schema/
# categor/integration/registr phrasing except the two exact drift-checked forms
# ("${TOOLS} tools" / "${PROV} providers"). This is what stops a THIRD hand-typed count
# (a "490 tool schemas" or "21 categories") from ever sitting stale in README again --
# instead of writing it as a fixed number, don't write it as a number at all.
# T-40 (2026-09-02, Fable rejection of the T-30 close): found live at "14-stage pipeline"
# / "16-container Docker stack" (README.md:60) -- two gaps in the pattern above, both
# fixed here so a third never repeats:
#   1. the word list was missing "stage"/"container" entirely -- these two counts about
#      our own infra can drift exactly like a tool/provider count (they already did once,
#      13-stage -> 14-stage, per the MODERATION-stage insertion 2026-09-01) and nothing
#      caught it because the regex never looked for those words at all.
#   2. even for the words it DID cover, the separator was " ?" (space only) -- it could
#      never have matched "14-stage" or "16-container" anyway, both hyphenated, not
#      spaced. Widened to "[ -]?" so both spacing styles are covered for every word.
# Fixed in README itself by removing the numbers ("multi-stage pipeline", "Docker stack",
# exact counts pushed to docs/architecture.md instead) -- this check is the guardrail
# against either number quietly coming back.
# T-0539: widened from README.md alone to every GitHub-side doc surface: provek.json, SECURITY.md,
# docs/*.md and packages/*/README.md. every file is held to the full word list (an optional "API"
# before the noun is covered, so "1300+ API tools" is caught). docs/releases/* is append-only history and is never scanned. The exempt files
# are dated analyses, a design note, a dated log and the roadmap, whose numbers are historical or
# thresholds, not live claims; the "As of <date>" snapshots are labelled in place.
README_NUM_EXEMPT=(
  "docs/OPERATOR-ACTION-registry-listings.md"
  "docs/OPERATOR-ACTION-smithery-listing-description.md"
  "docs/09-device-mcp-layer.md"
  "docs/ROADMAP.md"
)
# Ops docs that state the stack shape by design (README points here for exact stage/container
# counts): held to the tool/provider/schema/... classes, but not to stage/container counts.
README_NUM_OPS=(
  "docs/architecture.md"
  "docs/self-hosting.md"
  "docs/x402-facilitator.md"
)
README_NUM_FILES=()
README_NUM_OPS_FILES=()
for f in provek.json SECURITY.md docs/*.md packages/*/README.md; do
  [ -f "$f" ] || continue
  skip=0
  for ex in "${README_NUM_EXEMPT[@]}"; do [ "$f" = "$ex" ] && { skip=1; break; }; done
  [ "$skip" = "1" ] && continue
  ops=0
  for ex in "${README_NUM_OPS[@]}"; do [ "$f" = "$ex" ] && { ops=1; break; }; done
  if [ "$ops" = "1" ]; then README_NUM_OPS_FILES+=("$f"); else README_NUM_FILES+=("$f"); fi
done
STALE_README_NUMBERS=$( {
  grep -ohE '[0-9]{2,4}\+?[ -]?(API[ -])?(tool|provider|schema|categor|integration|registr|stage|container)[a-zA-Z]*' README.md 2>/dev/null
  grep -ohE '[0-9]{2,4}\+?[ -]?(API[ -])?(tool|provider|schema|categor|integration|registr|stage|container)[a-zA-Z]*' "${README_NUM_FILES[@]}" 2>/dev/null | grep -vE '^402 tool'
  grep -ohE '[0-9]{2,4}\+?[ -]?(API[ -])?(tool|provider|schema|categor|integration|registr)[a-zA-Z]*' "${README_NUM_OPS_FILES[@]}" 2>/dev/null | grep -vE '^402 tool'
  } | grep -vE "^${TOOLS} tools$|^${PROV} providers$" | sort -u || true)
# T-40: the MCP Registry badge hardcoded a version number ("MCP_Registry-v1.0.2-blue")
# that no drift check ever read -- same class of defect as the two above, just inside a
# shields.io badge URL instead of prose. Every OTHER badge in README (Security Audit,
# Deploy, License, Smithery, MPPScan) already carries no digit in its label; this check
# holds the MCP Registry badge to the same bar instead of adding a version-specific gate
# that would just be a fourth hand-typed regex to rot.
STALE_README_BADGE_NUM=$(grep -oE 'shields\.io/badge/[^)]*' README.md 2>/dev/null | grep -E '[0-9]' || true)
# ZZ-03-06 (zz-03 Q7 ruling-1, item 8 + subquestion 2): the README "no number" rule above
# extends to static/*.md and agent-skills/*.md -- this is what caught static/index.md and
# static/devto-article-1.md both claiming "13-stage pipeline" (real, runtime-verified count is
# 14, see pipeline.ts's verifyStageOrder()) while nothing read either file. Scoped to the stage
# COUNT claim specifically (not every historical number in devto-article-1.md's narrative,
# which is a dated blog post, not a live-synced surface) -- same reasoning as README's own
# "13-stage -> 14-stage" gap (T-40). Direction matters: matches "13-stage"/"13 stages" but not
# "Stage 1: AUTH" (number follows the word there, not before it).
# T-0173 (2026-09-23, ruling-1 task A): extended to static/video/templates/*.html -- the
# slideshow's own pipeline slide is exactly this class of surface (a hand-typed stage count in
# a title/caption) and had no guard against the same "13-stage" drift the rest of this check
# already exists to catch.
# T-0173 (ruling-2, attempt-2): -i added -- ruling-2's mutation "Multi-Stage Request Pipeline" ->
# "13-Stage Request Pipeline" in slide_pipeline.html passed clean because slide titles are Title
# Case and the regex was case-sensitive, so it never matched "13-Stage" (only lowercase "13-stage").
STALE_STAGE_COUNT=$(grep -rinoE '[0-9]{1,2}[ -]stages?\b' static/*.md static/.well-known/agent-skills/*.md static/video/templates/*.html 2>/dev/null || true)
# static/sitemap.xml must carry a <loc> for every static page + .well-known file we actually
# serve -- this is what caught the sitemap sitting stale since 2026-04-22 missing /pricing,
# /catalog, /connect, /policy/moderation (all shipped after that date). Read-only re-derivation
# of the same URL list gen-sitemap.sh builds, diffed against what is currently on disk.
STALE_SITEMAP=$(diff <(bash scripts/gen-sitemap.sh --print 2>/dev/null | grep -oE "<loc>[^<]+</loc>" | sort) \
  <(grep -oE "<loc>[^<]+</loc>" static/sitemap.xml 2>/dev/null | sort) || true)
# F6 (2026-09-02): the bare "PRV:</span><strong>N</strong>" sys-monitor shape (index/contact/
# privacy) has no adjacent "tools"/"providers" word, so the generic STALE regex above is
# structurally blind to it — this is exactly the shape that let index.html sit stale at 243/833
# while this script's own --check reported 0 drift. Checked directly, every run, not just when
# a fix pass happens to touch these files.
STALE_SYSMON=$(grep -hoE "PRV:</span><strong>[0-9]+</strong>|TOOLS:</span><strong>[0-9]+</strong>" static/index.html static/contact.html static/privacy.html static/terms.html static/policy-moderation.html 2>/dev/null \
  | grep -vE "^PRV:</span><strong>${PROV}</strong>$|^TOOLS:</span><strong>${TOOLS}</strong>$" | sort -u || true)
STALE_FOOTER_TOOLS=$(grep -hoE "TOOLS: [0-9]+<" static/index.html static/contact.html static/privacy.html static/dashboard.html 2>/dev/null \
  | grep -v "^TOOLS: ${TOOLS}<$" | sort -u || true)
STALE_BUILD=$(grep -hn "BUILD:" static/index.html static/dashboard.html 2>/dev/null \
  | grep -vF "BUILD: ${BUILD_LINK}" || true)
# ZZ-03-06 attempt-3 (Fable REJECT item 6): mcp.json/agent.json/ai-capabilities.json/ucp/
# acp.json/agent-skills/index.json/agent-skills/discover-tools.md's counts, versions, embedded
# prose numbers and sha256 hashes were, until this attempt, checked field-by-field here -- and
# confirmed to miss a stale number sitting in free-text description prose (see
# GEN_DISCOVERY_CHECK_RC below, which now replaces all of that with one byte-for-byte compare
# against a freshly rebuilt candidate). What's left here is the one check that byte-diffing
# gen-discovery.ts's OWN output can't cover: agreement between TWO INDEPENDENT generators
# (openapi.json from generate-openapi.ts, and the $TOOLS baseline this run already trusts) --
# this is the exact shape of the confirmed 52-path surplus bug (1436 TOOL_DEFINITIONS entries vs
# 1384 active tools), plus server-card.json's version, which nothing else checks.
# T-0185a (disputes/0185-agent-readiness-isitagentready-73.ruling-1.md, task A): this used to
# diff openapi.json's tool-path count against server-card.json's `tools` array length -- but the
# server-card no longer lists tools at all (SEP-2127 small-card format, see gen-card.ts), so that
# comparison lost its second side. Compare openapi.json directly against $TOOLS (the same active-
# tool-count baseline every other surface in this gate already trusts) instead of dropping the
# check -- this is what keeps catching a "1436 vs 1384" class surplus in generate-openapi.ts
# itself, which is the actual bug this check exists for.
STALE_DISCOVERY=$(python3 - "$TOOLS" <<'PY' 2>&1
import json, sys

TOOLS = int(sys.argv[1])

with open('package.json') as f:
    PKG_VERSION = json.load(f)['version']

problems = []


def load(path):
    try:
        return json.load(open(path))
    except FileNotFoundError:
        return None


openapi = load("static/.well-known/openapi.json")
openapi_discovery = load("static/.well-known/openapi-discovery.json")
server_card = load("static/.well-known/mcp/server-card.json")
if openapi is not None:
    tool_paths = len(openapi.get("paths", {})) - 3  # listTools, discoverTools, registerAgent
    if tool_paths != TOOLS:
        problems.append(f"openapi.json has {tool_paths} tool paths, baseline is {TOOLS} active tools")
if openapi_discovery is not None:
    # T-0187C: the root discovery doc has ONLY per-tool paths (no listTools/
    # discoverTools/registerAgent platform paths), so no -3 here -- its path
    # count must equal TOOLS exactly.
    discovery_tool_paths = len(openapi_discovery.get("paths", {}))
    if discovery_tool_paths != TOOLS:
        problems.append(
            f"openapi-discovery.json has {discovery_tool_paths} tool paths, baseline is {TOOLS} active tools"
        )
if server_card is not None:
    card_version = server_card.get("serverInfo", {}).get("version")
    if card_version != PKG_VERSION:
        problems.append(f"server-card.json serverInfo.version {card_version!r} != package.json {PKG_VERSION!r}")

print("\n".join(problems))
PY
)

# POS-1 (docs/03-SPECIFICATION.md §13, zz-03 Q5 ruling): a single canonical lead sentence,
# "One MCP + REST endpoint to {TOOLS} tools from {PROV} providers. No signup, no subscription,
# no API key to start...", replaces README/llms.txt's first sentence as of ZZ-03-09. If the
# distinctive "No signup, no subscription, no API key to start" phrase is found anywhere in
# README.md/static/llms.txt, its embedded {TOOLS}/{PROV} numbers must match baseline, fatal if
# not. If the phrase isn't present in a given file, that file reports clean (nothing to be
# stale there) rather than failing.
STALE_POSITIONING=$(python3 - "$TOOLS" "$PROV" <<'PY' 2>&1
import re, sys

TOOLS, PROV = int(sys.argv[1]), int(sys.argv[2])
problems = []
for path in ("README.md", "static/llms.txt"):
    try:
        text = open(path).read()
    except FileNotFoundError:
        continue
    for m in re.finditer(r"([0-9]+) tools from ([0-9]+) providers\. No signup, no subscription, no API key to start", text):
        if int(m.group(1)) != TOOLS or int(m.group(2)) != PROV:
            problems.append(f"{path}: canonical POS-1 sentence embeds {m.group(1)}/{m.group(2)}, baseline is {TOOLS}/{PROV}")
print("\n".join(problems))
PY
)

# POS-2 (docs/03-SPECIFICATION.md §13, zz-03 Q5 Rule 1, ZZ-03-09): explicit deny-list of
# unshipped-capability phrases across every lead surface. "best provider" is banned, but bare
# "Best" is not (POS-4 is a separate, operator-gated decision about the index.html title/h1 —
# not this regex). Fatal the moment any of these lands in copy, so a future edit can't
# reintroduce an overclaim silently; mutation-tested by inserting one of these phrases into
# README.md and confirming this goes red.
STALE_FORBIDDEN_POSITIONING=$(grep -rniE 'capability layer|intelligent routing|smart routing|automatic failover|fallback|execution layer|best provider' \
  README.md static/llms.txt static/ai.txt static/index.md static/index.html 2>/dev/null || true)

# POS-3 (docs/03-SPECIFICATION.md §13, zz-03 Q5 ruling Rule 4): docs/ROADMAP.md with strict
# line format `- [PLANNED|IN PROGRESS T-NNNN|SHIPPED YYYY-MM-DD <sha>|DROPPED YYYY-MM-DD
# <reason>] Q<N> — <one line>` is its OWN fleet task (ZZ-03-13, P1, not yet dispatched -- see
# 05-PROPOSED-FLEET-TASKS.md). Same reasoning as STALE_POSITIONING above: live but vacuous until
# docs/ROADMAP.md exists. Once it does, every line starting "- [" must match the strict format,
# every SHIPPED sha must resolve in this repo, and "Last reviewed: YYYY-MM-DD" (if present) must
# be <=45 days old.
STALE_ROADMAP=$(python3 - <<'PY' 2>&1
import re, subprocess
from datetime import date, datetime

path = "docs/ROADMAP.md"
try:
    lines = open(path).read().splitlines()
except FileNotFoundError:
    raise SystemExit

problems = []
line_re = re.compile(
    r"^- \[(PLANNED|IN PROGRESS T-\d+|SHIPPED \d{4}-\d{2}-\d{2} [0-9a-f]{7,40}|DROPPED \d{4}-\d{2}-\d{2} .+)\] Q\d+ — .+$"
)
for i, line in enumerate(lines, 1):
    if not line.startswith("- ["):
        continue
    if not line_re.match(line):
        problems.append(f"{path}:{i}: malformed roadmap line: {line}")
        continue
    m = re.search(r"SHIPPED \d{4}-\d{2}-\d{2} ([0-9a-f]{7,40})", line)
    if m:
        sha = m.group(1)
        rc = subprocess.run(["git", "cat-file", "-e", sha], capture_output=True)
        if rc.returncode != 0:
            problems.append(f"{path}:{i}: SHIPPED sha {sha} does not exist in this repo")

m = re.search(r"Last reviewed:\s*(\d{4}-\d{2}-\d{2})", "\n".join(lines))
if m:
    reviewed = datetime.strptime(m.group(1), "%Y-%m-%d").date()
    age = (date.today() - reviewed).days
    if age > 45:
        problems.append(f"{path}: Last reviewed {m.group(1)} is {age} days old (>45)")

print("\n".join(problems))
PY
)

# T-INT-19 (F-3, §7.4, §17): merchants_count / INTEGRATOR_FEE_PCT / INTEGRATOR_MIN_ORDER /
# SANDBOX_STATUS vs the mcp.json baseline: rendered phrases on pricing/llms, tokens (no
# hardcoded numbers) on /integrator/*. Same check in both modes -- self-heal just rendered them.
STALE_INTEGRATOR=$(python3 scripts/integrator-facts.py check 2>&1 || true)
# T-INT-27: homepage / ai.txt / index.md numbers vs the same baseline, both modes.
STALE_HOME=$(python3 scripts/home-facts.py check 2>&1 || true)
# T-0533: every example tool the docs name must be healthy (a row of discovery-snapshot.tsv); a provider
# going DOWN turns the docs red at the next cron, which is the intended signal. Both modes.
STALE_EXAMPLE_TOOLS=$(npx tsx scripts/check-static-tool-refs.ts 2>&1 >/dev/null || true)
# T-0341: one price range and one header bar, both generated from the committed snapshot via
# mcp.json (scripts/price-range.ts -> gen-discovery.ts -> home-facts.py), both modes.
STALE_PRICE_RANGE=$(python3 scripts/home-facts.py check-range 2>&1 || true)
STALE_HEADER_BAR=$(python3 scripts/home-facts.py check-bar 2>&1 || true)
# T-0543: claims table (config/site-claims.tsv) vs static/.well-known/site-facts.json, blocking, both modes
# (SITE-AUDIT-1026 item 2). Offline; live-only rows are scripts/site-audit-rerun.sh's job.
STALE_SITE_FACTS=$(python3 -I scripts/site-facts.py check 2>&1 || true)
case "$STALE_SITE_FACTS" in "site-facts: 0 failures"*) STALE_SITE_FACTS="" ;; esac

# T-0332: one tool-count formula (scripts/count-mcp-tools.ts). Prints all five numbers on every
# run; exits 1 naming the surface (mcp.json / openapi.json / snapshot) that disagrees with it.
STALE_MCP_COUNT=$(SYNC_COUNTS_SNAPSHOT="${SYNC_COUNTS_SNAPSHOT:-scripts/discovery-snapshot.tsv}" \
  npx tsx scripts/count-mcp-tools.ts --check 2>&1) && MCP_COUNT_RC=0 || MCP_COUNT_RC=$?
echo "$STALE_MCP_COUNT" | grep -v 'STALE_MCP_COUNT' || true
STALE_MCP_COUNT=$(echo "$STALE_MCP_COUNT" | grep 'STALE_MCP_COUNT' || true)
[ "$MCP_COUNT_RC" != "0" ] && [ -z "$STALE_MCP_COUNT" ] && STALE_MCP_COUNT="count-mcp-tools.ts --check failed to run (rc=$MCP_COUNT_RC)"

FAIL=0
STALE_SERVER_JSON=$(bash scripts/registry-version-check.sh . 2>&1) || { echo "sync-counts: $STALE_SERVER_JSON"; FAIL=1; }
[ -n "$STALE_MCP_COUNT" ] && { echo "sync-counts: STALE_MCP_COUNT:"; echo "$STALE_MCP_COUNT"; FAIL=1; }
[ -n "$STALE_PRICE_RANGE" ] && { echo "sync-counts: STALE_PRICE_RANGE — a static/ price range differs from the generated one:"; echo "$STALE_PRICE_RANGE"; FAIL=1; }
[ -n "$STALE_SITE_FACTS" ] && { echo "sync-counts: STALE_SITE_FACTS — a page or doc disagrees with the claims table / site-facts.json:"; echo "$STALE_SITE_FACTS"; FAIL=1; }
[ -n "$STALE_HEADER_BAR" ] && { echo "sync-counts: STALE_HEADER_BAR — a header bar differs from the generated one:"; echo "$STALE_HEADER_BAR"; FAIL=1; }
[ -n "$STALE_EXAMPLE_TOOLS" ] && { echo "sync-counts: STALE_EXAMPLE_TOOLS — a doc names a tool that is not healthy:"; echo "$STALE_EXAMPLE_TOOLS"; FAIL=1; }
[ -n "$STALE_HOME" ] && { echo "sync-counts: STALE homepage facts:"; echo "$STALE_HOME"; FAIL=1; }
[ -n "$STALE_INTEGRATOR" ] && { echo "sync-counts: STALE integrator facts:"; echo "$STALE_INTEGRATOR"; FAIL=1; }
[ -n "$STALE" ] && { echo "sync-counts: STALE text surfaces remain:"; echo "$STALE"; FAIL=1; }
[ -n "$STALE_AI_TXT" ] && { echo "sync-counts: STALE ai.txt 'Tools: N across' remains: $STALE_AI_TXT"; FAIL=1; }
[ -n "$STALE_CATALOG" ] && { echo "sync-counts: STALE api-catalog remains:"; echo "$STALE_CATALOG"; FAIL=1; }
[ -n "$STALE_SYSMON" ] && { echo "sync-counts: STALE sys-monitor bar(s) remain:"; echo "$STALE_SYSMON"; FAIL=1; }
[ -n "$STALE_BUILD" ] && { echo "sync-counts: STALE_BUILD — footer BUILD label is not the linked package.json version ${TAG}:"; echo "$STALE_BUILD"; FAIL=1; }
[ -n "$STALE_FOOTER_TOOLS" ] && { echo "sync-counts: STALE footer 'TOOLS: N' remain:"; echo "$STALE_FOOTER_TOOLS"; FAIL=1; }
[ -n "$STALE_README_PROSE" ] && { echo "sync-counts: STALE README prose remains:"; echo "$STALE_README_PROSE"; FAIL=1; }
[ -n "$STALE_README_NUMBERS" ] && { echo "sync-counts: README.md, provek.json, SECURITY.md, docs/*.md or packages/*/README.md has a number+tool/provider/schema/categor/integration/registr/stage/container phrase that isn't the two covered forms:"; echo "$STALE_README_NUMBERS"; FAIL=1; }
[ -n "$STALE_README_BADGE_NUM" ] && { echo "sync-counts: README.md has a shields.io badge with a hand-typed number remaining:"; echo "$STALE_README_BADGE_NUM"; FAIL=1; }
[ -n "$STALE_STAGE_COUNT" ] && { echo "sync-counts: STALE stage-count number in static/*.md or agent-skills/*.md (remove the number, don't update it):"; echo "$STALE_STAGE_COUNT"; FAIL=1; }
# T-0342: coverage regression guard + every robots.txt Sitemap: URL must answer 200.
# Fetching is scripts/check-robots-sitemaps.sh (SITEMAP_FETCH_CMD stub, local nginx by default).
# --no-fetch skips the network part (CI has no server); the coverage guard still runs.
SITEMAP_COVERAGE=""
if [ "$CHECK" = "1" ]; then
  for want in "/legal/aup" "/integrator"; do
    grep -q "<loc>https://apibase.pro${want}</loc>" static/sitemap.xml 2>/dev/null \
      || SITEMAP_COVERAGE="${SITEMAP_COVERAGE}  static/sitemap.xml lacks ${want}"$'\n'
  done
fi
ROBOTS_SITEMAP_404=""
if [ "$CHECK" = "1" ] && [ "$NO_FETCH" != "1" ]; then
  ROBOTS_SITEMAP_404=$(ROOT="$ROOT" bash scripts/check-robots-sitemaps.sh) || true
fi
# T-0344: page meta + shared footer on every HTML page (scripts/check-page-meta.sh; --no-fetch = static/ only).
PAGE_META_FAIL=""
if [ "$CHECK" = "1" ]; then
  if [ "$NO_FETCH" = "1" ]; then PAGE_META_FAIL=$(ROOT="$ROOT" bash scripts/check-page-meta.sh --no-fetch) || true
  else PAGE_META_FAIL=$(ROOT="$ROOT" bash scripts/check-page-meta.sh) || true; fi
  case "$PAGE_META_FAIL" in *"failures = 0"*) PAGE_META_FAIL="" ;; "") PAGE_META_FAIL="check-page-meta.sh produced no summary (missing or crashed)" ;; esac
fi
[ -n "$PAGE_META_FAIL" ] && { echo "sync-counts: PAGE_META — page meta / footer gate failed:"; echo "$PAGE_META_FAIL"; FAIL=1; }
# T-0367: one site header on every static page (scripts/site-nav.py; --no-fetch = static/ only).
SITE_NAV_FAIL=""
if [ "$CHECK" = "1" ]; then
  if [ "$NO_FETCH" = "1" ]; then SITE_NAV_FAIL=$(ROOT="$ROOT" python3 -I scripts/site-nav.py check --no-fetch) || true
  else SITE_NAV_FAIL=$(ROOT="$ROOT" python3 -I scripts/site-nav.py check) || true; fi
  case "$SITE_NAV_FAIL" in *"failures = 0"*) SITE_NAV_FAIL="" ;; "") SITE_NAV_FAIL="site-nav.py produced no summary (missing or crashed)" ;; esac
fi
[ -n "$SITE_NAV_FAIL" ] && { echo "sync-counts: SITE_NAV — site header gate failed:"; echo "$SITE_NAV_FAIL"; FAIL=1; }
[ -n "$SITEMAP_COVERAGE" ] && { echo "sync-counts: SITEMAP_COVERAGE — sitemap.xml coverage regression:"; printf '%s' "$SITEMAP_COVERAGE"; FAIL=1; }
[ -n "$ROBOTS_SITEMAP_404" ] && { echo "sync-counts: $ROBOTS_SITEMAP_404"; FAIL=1; }
[ -n "$STALE_SITEMAP" ] && { echo "sync-counts: STALE static/sitemap.xml — differs from the generated URL set:"; echo "$STALE_SITEMAP"; FAIL=1; }
[ -n "$STALE_DISCOVERY" ] && { echo "sync-counts: STALE discovery surface(s) remain:"; echo "$STALE_DISCOVERY"; FAIL=1; }
[ -n "$STALE_POSITIONING" ] && { echo "sync-counts: STALE_POSITIONING — canonical sentence disagrees with baseline:"; echo "$STALE_POSITIONING"; FAIL=1; }
[ -n "$STALE_FORBIDDEN_POSITIONING" ] && { echo "sync-counts: STALE_FORBIDDEN_POSITIONING — banned unshipped-capability phrase found:"; echo "$STALE_FORBIDDEN_POSITIONING"; FAIL=1; }
[ -n "$STALE_ROADMAP" ] && { echo "sync-counts: STALE_ROADMAP — docs/ROADMAP.md format/SHA/freshness violation(s):"; echo "$STALE_ROADMAP"; FAIL=1; }
# T-1151: gen-discovery.ts --check runs in BOTH modes, so self-heal never prints OK on a red tree.
GEN_DISCOVERY_CHECK_OUT="$(SYNC_COUNTS_SNAPSHOT="scripts/discovery-snapshot.tsv" npx tsx scripts/gen-discovery.ts --check 2>&1)" \
  && GEN_DISCOVERY_CHECK_RC=0 || GEN_DISCOVERY_CHECK_RC=$?
[ "$GEN_DISCOVERY_CHECK_RC" != "0" ] && { echo "sync-counts: STALE — gen-discovery.ts --check found byte-for-byte drift:"; echo "$GEN_DISCOVERY_CHECK_OUT"; FAIL=1; }
if [ "$CHECK" = "1" ]; then
  [ "$GEN_SITE_FACTS_CHECK_RC" != "0" ] && { echo "sync-counts: STALE_SITE_FACTS — gen-site-facts.ts --check found byte-for-byte drift:"; echo "$GEN_SITE_FACTS_CHECK_OUT"; FAIL=1; }
  [ "$GEN_OPENAPI_CHECK_RC" != "0" ] && { echo "sync-counts: STALE — generate-openapi.ts --check found byte-for-byte drift:"; echo "$GEN_OPENAPI_CHECK_OUT"; FAIL=1; }
fi

# T-0591 / T-0697: static/llms-full.txt is generated from llms.txt and the .md pages it links; checked in
# BOTH modes so self-heal never reports OK on a tree whose --check would be red.
STALE_LLMS_FULL=$(npx tsx scripts/llms-full.ts --check 2>&1 >/dev/null) || { echo "sync-counts: $STALE_LLMS_FULL"; FAIL=1; }

if [ "$FAIL" = "0" ]; then
  if [ "$CHECK" = "1" ]; then
    echo "sync-counts: OK (--check, 0 drift) — ai.txt/llms.txt/api-catalog/server-card.json all agree on the $TOOLS tools / $PROV providers baseline, live DB within ${FRESHNESS_TOLERANCE_PCT}% of it"
  else
    echo "sync-counts: OK, 0 stale ($CHANGED changed) — ai.txt/llms.txt/api-catalog/server-card.json/DB all agree on $TOOLS tools / $PROV providers"
  fi
else
  if [ "$CHECK" = "1" ]; then
    echo "sync-counts: DRIFT DETECTED (--check) — surfaces disagree with DB truth, run without --check to self-heal"
  else
    echo "sync-counts: FAILED — discovery surfaces disagree, refusing to report success"
  fi
  exit 1
fi
