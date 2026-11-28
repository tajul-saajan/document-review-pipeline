#!/usr/bin/env bash
# 8. Redis FLUSHALL mid-extraction, then restart the stack: nothing that existed is lost and
# nothing is left stuck in queued/extracting.
source "$(dirname "$0")/lib.sh"

bold "8. Redis FLUSHALL mid-extraction + restart → nothing lost, nothing stuck"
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
gained=$(sql "SELECT count(*) FROM extracted_values x JOIN document_versions v ON v.id=x.version_id WHERE v.document_id='$id'")
check "$after" "$(awk -v g="$gained" '{ $5 = $5 + g; print }' <<<"$before")" \
  "same documents, versions and reviews; values +$gained from the interrupted document"
finish
