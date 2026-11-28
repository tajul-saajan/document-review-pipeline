#!/usr/bin/env bash
# 9c. A parse failure is a state, not an exception: a PDF with no text layer (like a scan) ends
# visibly failed with a clear reason, without calling the LLM, and stays retryable.
source "$(dirname "$0")/lib.sh"

bold "9c. PDF with no text (parse failure) → visibly failed, retryable"
# A valid one-page PDF with nothing on the page; no fixture needed.
dir=$(mktemp -d "${TMPDIR:-/tmp}/smoke.XXXXXX")
pdf=$dir/blank.pdf
printf '%%PDF-1.4\n1 0 obj <</Type /Catalog /Pages 2 0 R>> endobj\n2 0 obj <</Type /Pages /Kids [3 0 R] /Count 1>> endobj\n3 0 obj <</Type /Page /Parent 2 0 R /MediaBox [0 0 612 792]>> endobj\ntrailer <</Root 1 0 R /Size 4>>\n%%%%EOF\n' >"$pdf"

id=$(upload invoice "$pdf" "Smoke: no-text PDF")
rm -rf "$dir"
check "$(wait_for "$id" "extracted|failed" 60)" failed "extraction failed"
reason=$(last_error "$id")
info "reason: $reason"
case "$reason" in
  *"no extractable text"*) pass "the reason says why" ;;
  *) fail "unexpected reason: $reason" ;;
esac
check "$(sql "SELECT count(*) FROM extraction_attempts a JOIN document_versions v ON v.id=a.version_id WHERE v.document_id='$id' AND a.model IS NOT NULL")" 0 \
  "no LLM call was made"

# Retryable: the retry is accepted and re-runs; this file can only fail again.
check "$(retry "$id")" 202 "retry accepted"
check "$(wait_for "$id" "failed" 60)" failed "failed again on retry, still retryable"
check "$(attempt_count "$id" failed)" 2 "two failed attempts recorded"
finish
