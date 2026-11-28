#!/usr/bin/env bash
# 7. docker compose restart mid-extraction: the version recovers on its own. Postgres restarts under
# the draining worker; a lost connection isn't a failure of the document, so the run either
# finishes or is reclaimed after its lease (~40s) and extracted. Ending `failed` is a regression.
# If interrupted mid-restart, bring the stack back with `docker compose up -d`.
source "$(dirname "$0")/lib.sh"

bold "7. docker compose restart mid-extraction → recovers on its own (finished or reclaimed)"
if ! id=$(upload_and_catch_extracting "Smoke: restart"); then
  fail "could not catch it mid-extraction"
  finish
fi
info "status before restart: $(status "$id")"
start=$(now)
docker compose restart >/dev/null 2>&1
info "stack restarted after $(since "$start")"
follow "$id" "$start" 180

case "$LAST_STATUS" in
  extracted)
    attempts=$(attempts_of "$id")
    case "$attempts" in
      1) pass "the in-flight run finished" ;;
      2 | 3) pass "the interrupted run was reclaimed after its lease expired, and extracted" ;;
      *) fail "extracted, but couldn't read its attempts ('$attempts')" ;;
    esac
    ;;
  failed)
    fail "ended failed instead of recovering: $(last_error "$id")"
    info "retrying so the data is left clean"
    retry "$id" >/dev/null
    wait_for "$id" "extracted|failed" 120 >/dev/null
    ;;
  *) fail "stuck: $LAST_STATUS" ;;
esac
finish
