#!/usr/bin/env bash
# 6. Kill the worker mid-extraction and start it again: the version is reclaimed once its lease
# expires (LEASE_MS + RECONCILE_INTERVAL_MS ≈ 40s worst case) and extracted, and the killed run
# leaves nothing behind.
source "$(dirname "$0")/lib.sh"
restore_worker_on_exit

bold "6. Worker killed mid-extraction → reclaimed within lease + reconcile interval"
if ! id=$(upload_and_catch_extracting "Smoke: kill worker"); then
  fail "could not catch it mid-extraction"
  finish
fi
info "status before kill: $(status "$id")"
docker compose kill worker >/dev/null 2>&1
start=$(now)
docker compose up -d worker >/dev/null 2>&1
info "worker killed and started again"

lease_ms=$(docker compose exec -T worker printenv LEASE_MS 2>/dev/null || echo 30000)
reconcile_ms=$(docker compose exec -T worker printenv RECONCILE_INTERVAL_MS 2>/dev/null || echo 10000)
# Reclaim within lease + reconcile interval, plus generous room for the re-run's extraction.
bound=$(((${lease_ms//[^0-9]/} + ${reconcile_ms//[^0-9]/}) / 1000 + 30))

follow "$id" "$start" 180
took=$(($(now) - start))
check "$LAST_STATUS" extracted "extracted after t+${took}s"
# attempts=2 proves the run really was interrupted and reclaimed, not finished before the kill.
check "$(attempts_of "$id")" 2 "reclaimed (claimed twice)"
check "$(attempt_count "$id")" 1 "one attempt row (the killed run wrote nothing)"
if [ "$took" -le "$bound" ]; then pass "recovered within ${bound}s"; else fail "took ${took}s, more than ${bound}s"; fi
finish
