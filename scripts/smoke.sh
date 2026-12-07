#!/usr/bin/env bash
# Smoke test a deployed stack: health, readiness, and (with an API key and a reachable mock agent) the main flow end to
# end without speech or model keys: two agents (good and broken), Hindi and Tamil scenarios, a baseline run (with an
# idempotent retry) that must pass the gate, then a candidate run against it that must fail it on a Tamil regression.
# Usage: scripts/smoke.sh <base-url> [api-key] [agent-base-url as the API sees it, default http://mock-agent:4000]
set -euo pipefail
BASE="${1:?usage: smoke.sh <base-url> [api-key] [agent-base-url]}"
KEY="${2:-}"
AGENT="${3:-http://mock-agent:4000}"
fail() { echo "SMOKE FAIL: $*" >&2; exit 1; }
status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
field() { sed -n "s/^{\"$1\":\([0-9][0-9]*\).*/\1/p"; }

[ "$(status "$BASE/healthz")" = 200 ] || fail "healthz"
[ "$(status "$BASE/readyz")" = 200 ] || fail "readyz"

if [ -n "$KEY" ]; then
  AUTH=(-H "authorization: Bearer $KEY" -H "content-type: application/json")
  post() { curl -sf -X POST "$BASE$1" "${AUTH[@]}" "${@:3}" -d "$2"; }
  S="smoke-$RANDOM$RANDOM"
  GOOD=$(post /v1/agents "{\"name\":\"$S-good\",\"url\":\"$AGENT/\"}" | field id)
  BROKEN=$(post /v1/agents "{\"name\":\"$S-broken\",\"url\":\"$AGENT/broken\"}" | field id)
  [ -n "$GOOD" ] && [ -n "$BROKEN" ] || fail "create agents"
  HI=$(post /v1/scenarios "{\"name\":\"$S-hi\",\"language\":\"hi-IN\",\"turns\":[{\"say\":\"मेरा बैलेंस बताइए\",\"expectAny\":[\"बैलेंस\"]}]}" | field id)
  TA=$(post /v1/scenarios "{\"name\":\"$S-ta\",\"language\":\"ta-IN\",\"turns\":[{\"say\":\"என் கணக்கு இருப்பு என்ன\",\"expectAny\":[\"இருப்பு\"]}]}" | field id)
  [ -n "$HI" ] && [ -n "$TA" ] || fail "create scenarios"

  wait_done() {
    for _ in $(seq 1 60); do
      curl -sf "$BASE/v1/runs/$1" "${AUTH[@]}" | grep -q '"status":"done"' && return 0
      sleep 1
    done
    fail "run $1 did not finish"
  }
  BODY="{\"agentId\":$GOOD,\"label\":\"v1\",\"scenarioIds\":[$HI,$TA]}"
  IDEM="smoke-$RANDOM-$RANDOM"
  RUN=$(post /v1/runs "$BODY" -H "idempotency-key: $IDEM" | field id)
  [ -n "$RUN" ] || fail "start run"
  [ "$(post /v1/runs "$BODY" -H "idempotency-key: $IDEM" | field id)" = "$RUN" ] || fail "idempotent retry started a second run"
  wait_done "$RUN"
  curl -sf "$BASE/v1/runs/$RUN" "${AUTH[@]}" | grep -q '"successRate":1' || fail "baseline run $RUN did not succeed"
  curl -sf "$BASE/v1/runs/$RUN/gate" "${AUTH[@]}" | grep -q '"status":"pass"' || fail "gate should pass run $RUN"

  NEXT=$(post /v1/runs "{\"agentId\":$BROKEN,\"label\":\"v2\",\"scenarioIds\":[$HI,$TA],\"baselineRunId\":$RUN}" | field id)
  wait_done "$NEXT"
  GATE=$(curl -sf "$BASE/v1/runs/$NEXT/gate" "${AUTH[@]}")
  echo "$GATE" | grep -q '"status":"fail"' || fail "gate should fail run $NEXT: $GATE"
  echo "$GATE" | grep -q 'regressed' || fail "gate should name the regression: $GATE"
fi
echo "smoke ok: $BASE"
