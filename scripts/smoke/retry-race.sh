#!/usr/bin/env bash
# 9b. The impatient user: two retries of a failed document at once → one 202, one 409, and a single
# extraction.   Usage: scripts/smoke/retry-race.sh <documentId>
source "$(dirname "$0")/lib.sh"

id=${1:?usage: scripts/smoke/retry-race.sh <documentId of a failed document>}

bold "9b. Impatient user: two retries at once → one 202, one 409, one extraction"
first=$(mktemp)
retry "$id" >"$first" &
second=$(retry "$id")
wait
info "responses: $(cat "$first") $second"
check "$(printf '%s\n%s\n' "$(cat "$first")" "$second" | sort | tr '\n' ' ')" "202 409 " "one accepted, one refused"
rm -f "$first"
check "$(wait_for "$id" "extracted|failed" 120)" extracted "extracted once"
check "$(attempt_count "$id" succeeded)" 1 "one succeeded attempt"
finish
