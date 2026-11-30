#!/usr/bin/env bash
# UC-627 Meteostat (weather station observations) smoke test (5 tools)
# Verifies: catalog presence, schema+desc, dashboard, OpenAPI, upstream reachability + value sanity
set -euo pipefail

BASE_URL="${BASE_URL:-http://localhost:8880}"

green() { printf "\033[32m%s\033[0m\n" "$1"; }
red()   { printf "\033[31m%s\033[0m\n" "$1"; }

PASS=0; FAIL=0
check() { if [ "$2" = "PASS" ]; then green "  PASS  $1"; PASS=$((PASS+1)); else red "  FAIL  $1"; FAIL=$((FAIL+1)); fi; }

echo "=== UC-627 Meteostat Smoke Test ==="
echo "Target: $BASE_URL"
echo

# 1. Health
echo "1/6 Health"
curl -s "$BASE_URL/health/ready" | grep -q '"status":"ready"' && check "health/ready" PASS || check "health/ready" FAIL

# 2. 5 meteostat tools in catalog
echo "2/6 Catalog"
N=$(curl -s "$BASE_URL/api/v1/tools?view=full&limit=2000" | python3 -c "import sys,json; d=json.load(sys.stdin); print(sum(1 for t in d['data'] if t['id'].startswith('meteostat.')))")
[ "$N" = "5" ] && check "5 meteostat tools in catalog" PASS || check "expected 5 meteostat tools, got $N" FAIL

# 3. Tool detail schema + non-trivial description (all 5 tools)
echo "3/6 Tool detail schema"
ALL_OK=1
for tool in meteostat.stations_nearby meteostat.station_info meteostat.daily_data meteostat.monthly_data meteostat.hourly_data; do
  R=$(curl -s "$BASE_URL/api/v1/tools/$tool")
  OK=$(echo "$R" | python3 -c "import sys,json; t=json.load(sys.stdin); print('1' if t.get('input_schema',{}).get('properties') and t.get('description','')!=t.get('name','') else '0')" 2>/dev/null || echo "0")
  [ "$OK" = "1" ] || ALL_OK=0
done
[ "$ALL_OK" = "1" ] && check "all meteostat tools have schema+desc" PASS || check "one or more meteostat tools missing schema or desc" FAIL

# 4. Dashboard registers meteostat
echo "4/6 Dashboard provider entry"
R=$(curl -s "$BASE_URL/api/v1/dashboard")
echo "$R" | python3 -c "import sys,json; d=json.load(sys.stdin); m=[p for p in d['providers'] if p['provider']=='meteostat']; sys.exit(0 if (m and m[0]['tool_count']==5) else 1)" \
  && check "meteostat in dashboard with tool_count=5" PASS \
  || check "meteostat missing from dashboard" FAIL

# 5. OpenAPI MPP discovery
echo "5/6 OpenAPI MPP discovery"
HITS=$(curl -s "$BASE_URL/.well-known/openapi.json" | python3 -c "import sys,json; s=json.load(sys.stdin); print(sum(1 for path in s.get('paths',{}) if '/meteostat.' in path))")
[ "$HITS" -ge 5 ] && check "$HITS meteostat routes in OpenAPI" PASS || check "expected 5+ meteostat routes, got $HITS" FAIL

# 6. Upstream reachability + value sanity (no auth) — station metadata + station directory
echo "6/6 Upstream data.meteostat.net / bulk.meteostat.net"
STATION_NAME=$(curl -s -4 -m 15 "https://data.meteostat.net/stations/10637.json" | python3 -c "
import sys, json
d = json.load(sys.stdin)
print(d.get('name', {}).get('en', ''))
")
[ -n "$STATION_NAME" ] && check "data.meteostat.net station lookup returned: ${STATION_NAME}" PASS || check "data.meteostat.net station lookup returned no result" FAIL

echo
echo "=== Results ==="
echo "Passed: $PASS/$((PASS+FAIL))"
if [ "$FAIL" -gt 0 ]; then
  red "=== SOME TESTS FAILED ==="
  exit 1
else
  green "=== All UC-627 tests passed ==="
fi
