#!/usr/bin/env bash
# 5. A new version arriving while the previous one is extracting supersedes it; the superseded
# run is fenced out and stores nothing; the new version extracts.
source "$(dirname "$0")/lib.sh"

bold "5. New version while the previous one is extracting"
id=$(upload invoice "$INVOICE" "Smoke: supersede")
wait_for "$id" "extracted|failed" 120 >/dev/null
check "$(new_version "$id" "$INVOICE")" 201 "v2 uploaded"
wait_for "$id" "extracting" 30 >/dev/null && info "v2 is extracting"
start=$(now)
check "$(new_version "$id" "$INVOICE")" 201 "v3 uploaded while v2 extracts"
wait_for "$id" "extracted|failed" 120 >/dev/null
info "v3 settled at t+$(since "$start"); waiting for v2's fenced-out run to end"
sleep 15

sql "SELECT 'v'||version_no||' '||status||' attempts='||attempts||' values='||(SELECT count(*) FROM extracted_values x WHERE x.version_id=v.id) FROM document_versions v WHERE document_id='$id' ORDER BY version_no" |
  sed 's/^/   /'
check "$(sql "SELECT status FROM document_versions WHERE document_id='$id' AND version_no=2")" superseded "v2 superseded"
check "$(sql "SELECT count(*) FROM extracted_values x JOIN document_versions v ON v.id=x.version_id WHERE v.document_id='$id' AND v.version_no=2")" 0 \
  "v2 stored no values"
check "$(sql "SELECT status FROM document_versions WHERE document_id='$id' AND version_no=3")" extracted "v3 extracted"
finish
