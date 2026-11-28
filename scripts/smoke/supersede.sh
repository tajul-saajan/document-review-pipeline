#!/usr/bin/env bash
# 5. A new version arriving while the previous one is extracting supersedes it; the superseded
# run is fenced out and stores nothing; the new version extracts.
source "$(dirname "$0")/lib.sh"

bold "5. New version while the previous one is extracting"
id=$(upload invoice "$INVOICE" "Smoke: supersede")
require_extracted "$id" "v1"
check "$(new_version "$id" "$INVOICE")" 201 "v2 uploaded"
# Only a v2 already claimed (extracting) tests the fencing; a still-queued v2 would just be
# superseded before any run started.
if ! wait_for "$id" "extracting" 30 >/dev/null; then
  fail "never caught v2 extracting (status: $(status "$id")); run it again"
  finish
fi
v2=$(version_id "$id" 2)
info "v2 is extracting"
start=$(now)
check "$(new_version "$id" "$INVOICE")" 201 "v3 uploaded while v2 extracts"
wait_for "$id" "extracted|failed" 120 >/dev/null
info "v3 settled at t+$(since "$start"); waiting for v2's in-flight run to end"
# The worker logs "version <id>: skipped" when a run's fenced write matched nothing.
if wait_for_log "version $v2: skipped" 90; then
  pass "v2's in-flight run ended skipped (fenced out)"
else
  fail "v2's run never reported 'skipped' within 90s"
fi

sql "SELECT 'v'||version_no||' '||status||' attempts='||attempts||' values='||(SELECT count(*) FROM extracted_values x WHERE x.version_id=v.id) FROM document_versions v WHERE document_id='$id' ORDER BY version_no" |
  sed 's/^/   /'
check "$(sql "SELECT status FROM document_versions WHERE id='$v2'")" superseded "v2 superseded"
check "$(sql "SELECT count(*) FROM extracted_values WHERE version_id='$v2'")" 0 "v2 stored no values"
check "$(sql "SELECT count(*) FROM extraction_attempts WHERE version_id='$v2'")" 0 "v2 recorded no attempt"
check "$(sql "SELECT status FROM document_versions WHERE document_id='$id' AND version_no=3")" extracted "v3 extracted"
finish
