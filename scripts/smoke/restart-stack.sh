#!/usr/bin/env bash
# 7. docker compose restart mid-extraction: the version recovers on its own. Postgres restarts under
# the draining worker; a lost connection isn't a failure of the document, so the run either
# finishes or is reclaimed after its lease (~40s) and extracted. Ending `failed` is a regression.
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
    if [ "$(sql "SELECT attempts FROM document_versions WHERE document_id='$id'")" -gt 1 ]; then
      pass "the interrupted run was reclaimed after its lease expired, and extracted"
    else
      pass "the in-flight run finished"
    fi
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
