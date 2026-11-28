#!/usr/bin/env bash
# 8. Redis FLUSHALL loses nothing and leaves nothing stuck, because Postgres is the record:
#   A. a version still queued, whose job existed only in Redis, is re-enqueued by the reconciler;
#   B. a version mid-extraction during FLUSHALL + a stack restart recovers on its own.
# If interrupted mid-restart, bring the stack back with `docker compose up -d`.
source "$(dirname "$0")/lib.sh"
restore_worker_on_exit

bold "8A. Redis FLUSHALL while a version is queued → re-enqueued from Postgres"
docker compose stop worker >/dev/null 2>&1
queued=$(upload invoice "$INVOICE" "Smoke: flush (queued)")
check "$(status "$queued")" queued "uploaded with the worker stopped: its job is only in Redis"
docker compose exec -T redis redis-cli FLUSHALL >/dev/null
check "$(docker compose exec -T redis redis-cli DBSIZE | tr -d '\r')" 0 "Redis empty after FLUSHALL"
start=$(now)
docker compose start worker >/dev/null 2>&1
check "$(wait_for "$queued" "extracted|failed" 120)" extracted "extracted after t+$(since "$start") (reconciler re-enqueued it)"

bold "8B. Redis FLUSHALL mid-extraction + stack restart → nothing lost, nothing stuck"
if ! id=$(upload_and_catch_extracting "Smoke: flush"); then
  fail "could not catch it mid-extraction"
  finish
fi
before=$(totals)
info "before: $before"
docker compose exec -T redis redis-cli FLUSHALL >/dev/null
info "Redis keys after FLUSHALL: $(docker compose exec -T redis redis-cli DBSIZE)"
start=$(now)
docker compose restart >/dev/null 2>&1
follow "$id" "$start" 180
# The stack restart takes Postgres down too; the run must recover on its own (reclaimed after its
# lease). Ending failed is a regression, retried here only to leave the data clean.
if [ "$LAST_STATUS" = failed ]; then
  fail "interrupted version ended failed instead of recovering: $(last_error "$id")"
  retry "$id" >/dev/null
  wait_for "$id" "extracted|failed" 120 >/dev/null
fi
check "$(status "$id")" extracted "interrupted document completed on its own"

sleep 2
after=$(totals)
info "after:  $after"
check "$(sql "SELECT count(*) FROM document_versions WHERE status IN ('queued','extracting')")" 0 \
  "nothing stuck in queued/extracting"
# Everything that existed before is still there; only the interrupted document gained values.
# Counts the whole database, so don't upload anything else while this runs.
gained=$(sql "SELECT count(*) FROM extracted_values x JOIN document_versions v ON v.id=x.version_id WHERE v.document_id='$id'")
check "$after" "$(awk -v g="$gained" '{ $5 = $5 + g; print }' <<<"$before")" \
  "same documents, versions and reviews; values +$gained from the interrupted document"
finish
