#!/usr/bin/env bash
# 7. docker compose restart mid-extraction: the version either finishes, is reclaimed after its
# lease expires, or ends visibly failed and a retry completes it. Never stuck. Which one depends on
# where the run was when Postgres went down.
source "$(dirname "$0")/lib.sh"

bold "7. docker compose restart mid-extraction → finished, reclaimed, or visibly failed and retryable"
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
    info "reason: $(last_error "$id")"
    pass "visibly failed, not stuck; retrying"
    retry "$id" >/dev/null
    check "$(wait_for "$id" "extracted|failed" 120)" extracted "retry completed it"
    ;;
  *) fail "stuck: $LAST_STATUS" ;;
esac
finish
