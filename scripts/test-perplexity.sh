#!/bin/bash
# Smoke test for Perplexity Search (UC-820). No billed calls: health, catalog, schema, upstream auth rejection.

BASE="${BASE:-https://apibase.pro}"
PASS=0
FAIL=0

check() {
  if [ "$2" = "ok" ]; then echo "  PASS: $1"; PASS=$((PASS + 1)); else echo "  FAIL: $1 - $2"; FAIL=$((FAIL + 1)); fi
}

echo "=== perplexity Smoke Test ==="

STATUS=$(curl -s "$BASE/health/ready" | python3 -c "import sys,json; print(json.load(sys.stdin)['status'])" 2>/dev/null)
check "Health ready" "$([ "$STATUS" = "ready" ] && echo ok || echo "$STATUS")"

HAS=$(curl -s "$BASE/api/v1/tools/perplexity.search" | python3 -c "
import sys,json; t=json.load(sys.stdin)
print('ok' if t.get('input_schema',{}).get('properties') else 'no schema')" 2>/dev/null)
check "perplexity.search schema populated" "$HAS"

CODE=$(curl -s -o /dev/null -w '%{http_code}' https://api.perplexity.ai/v1/models)
check "upstream rejects a keyless request (401)" "$([ "$CODE" = "401" ] && echo ok || echo "HTTP $CODE")"

echo "Passed: $PASS Failed: $FAIL"
[ "$FAIL" = "0" ]
