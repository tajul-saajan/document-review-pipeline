#!/usr/bin/env bash
# 2. POST /documents returns at once, before any extraction; the document extracts afterwards.
source "$(dirname "$0")/lib.sh"

bold "2. Upload returns immediately, before extraction"
start=$(now)
out=$(curl -s -w '\n%{http_code} %{time_total}' --form-string type=invoice \
  --form-string "title=Smoke: upload timing" -F "file=@$INVOICE" "$API/documents")
read -r code took <<<"$(tail -1 <<<"$out")"
id=$(head -1 <<<"$out" | jq -r .id)
info "POST /documents → HTTP $code in ${took}s, status $(head -1 <<<"$out" | jq -r .status)"
check "$code" 201 "upload accepted"
if awk "BEGIN{exit !($took < 1)}"; then pass "responded in under 1s"; else fail "took ${took}s"; fi
check "$(wait_for "$id" "extracted|failed" 120)" extracted "extracted afterwards, at t+$(since "$start")"
finish
