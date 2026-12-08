#!/usr/bin/env bash
# Smoke test a deployed stack: health, readiness, and (with an API key) the main flow end to end without tracker or
# model keys: create a project (with an idempotent retry), send a recorded session with rage clicks and a JS error from
# the browser's ingest key, and wait for the worker to turn it into drafted bug tickets.
# Usage: scripts/smoke.sh <base-url> [api-key]
set -euo pipefail
BASE="${1:?usage: smoke.sh <base-url> [api-key]}"
KEY="${2:-}"
fail() { echo "SMOKE FAIL: $*" >&2; exit 1; }
status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

[ "$(status "$BASE/healthz")" = 200 ] || fail "healthz"
[ "$(status "$BASE/readyz")" = 200 ] || fail "readyz"

if [ -n "$KEY" ]; then
  AUTH=(-H "authorization: Bearer $KEY" -H "content-type: application/json")
  S="smoke-$RANDOM$RANDOM"
  IDEM="idem-$S"
  CREATED=$(curl -sf -X POST "$BASE/v1/projects" "${AUTH[@]}" -H "idempotency-key: $IDEM" -d "{\"name\":\"$S\"}")
  PROJECT=$(echo "$CREATED" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  INGEST=$(echo "$CREATED" | sed -n 's/.*"ingestKey":"\([^"]*\)".*/\1/p')
  [ -n "$PROJECT" ] && [ -n "$INGEST" ] || fail "create project: $CREATED"
  AGAIN=$(curl -sf -X POST "$BASE/v1/projects" "${AUTH[@]}" -H "idempotency-key: $IDEM" -d "{\"name\":\"$S\"}")
  echo "$AGAIN" | grep -q "\"id\":$PROJECT," || fail "idempotent retry created a second project: $AGAIN"
  echo "$AGAIN" | grep -q ingestKey && fail "idempotent replay revealed the ingest key"

  T=1700000000000
  SNAP="{\"type\":2,\"timestamp\":$((T+10)),\"data\":{\"node\":{\"type\":0,\"id\":1,\"childNodes\":[{\"type\":2,\"id\":10,\"tagName\":\"button\",\"attributes\":{},\"childNodes\":[{\"type\":3,\"id\":11,\"textContent\":\"Pay now\"}]}]}}}"
  click() { echo "{\"type\":3,\"timestamp\":$((T+$1)),\"data\":{\"source\":2,\"type\":2,\"id\":10,\"x\":100,\"y\":200}}"; }
  CHUNK0="[{\"type\":4,\"timestamp\":$T,\"data\":{\"href\":\"https://shop.test/checkout\"}},$SNAP]"
  CHUNK1="[$(click 1000),$(click 1200),$(click 1400),{\"type\":5,\"timestamp\":$((T+1500)),\"data\":{\"tag\":\"error\",\"payload\":{\"message\":\"TypeError: total is undefined\"}}}]"
  ing() { curl -sf -X POST "$BASE/v1/ingest" -H "authorization: Bearer $INGEST" -H "content-type: application/json" -d "$1"; }
  ing "{\"sessionId\":\"$S-session\",\"seq\":0,\"events\":$CHUNK0}" | grep -q stored || fail "ingest chunk 0"
  ing "{\"sessionId\":\"$S-session\",\"seq\":0,\"events\":$CHUNK0}" | grep -q duplicate || fail "a retried chunk was stored twice"
  ing "{\"sessionId\":\"$S-session\",\"seq\":1,\"events\":$CHUNK1,\"end\":true}" | grep -q stored || fail "ingest chunk 1"

  for _ in $(seq 1 60); do
    BUGS=$(curl -sf "$BASE/v1/projects/$PROJECT/bugs" "${AUTH[@]}")
    [ "$(echo "$BUGS" | grep -o '"status":"drafted"' | wc -l | tr -d ' ')" = 2 ] && break
    sleep 1
  done
  echo "$BUGS" | grep -q '"kind":"rage_click"' || fail "no rage-click bug: $BUGS"
  echo "$BUGS" | grep -q '"kind":"js_error"' || fail "no js-error bug: $BUGS"
  [ "$(echo "$BUGS" | grep -o '"status":"drafted"' | wc -l | tr -d ' ')" = 2 ] || fail "bugs not drafted: $BUGS"
fi
echo "smoke ok: $BASE"
