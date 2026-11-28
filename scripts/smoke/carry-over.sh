#!/usr/bin/env bash
# 3. Invoice v2: after approving v1, exactly due_date and total_amount need review, the other three
# are carried over, and v1 stays readable. (The UI shows this best; this is the backup.)
source "$(dirname "$0")/lib.sh"

bold "3. Invoice v2: only the changed values need review"
id=$(upload invoice "$INVOICE" "Smoke: carry-over")
wait_for "$id" "extracted|failed" 120 >/dev/null
for v in $(curl -s "$API/documents/$id" | jq -r '.values[].id'); do
  curl -s -o /dev/null -H 'Content-Type: application/json' -d '{"action":"approve"}' "$API/values/$v/review"
done
info "v1: $(curl -s "$API/documents/$id/progress" | jq -c '{approved, pending}')"

start=$(now)
check "$(new_version "$id" "$INVOICE_V2")" 201 "v2 uploaded"
wait_for "$id" "extracted|failed" 120 >/dev/null
info "v2 extracted at t+$(since "$start")"
curl -s "$API/documents/$id" | jq -r '.values[] | "   \(.field)\t\(.reviewState)\t\(.sourceText // "gap")\(if .previous and .previous.value != .value then "\twas \(.previous.sourceText) in v\(.previous.versionNo)" else "" end)"' |
  column -t -s $'\t'

pending=$(curl -s "$API/documents/$id" | jq -r '[.values[] | select(.reviewState=="pending") | .field] | sort | join(",")')
check "$pending" "due_date,total_amount" "pending fields"
check "$(curl -s "$API/documents/$id/progress" | jq -r .carriedOver)" 3 "carried over"
check "$(curl -s "$API/documents/$id?version=1" | jq -r '[.values[] | select(.reviewState=="approved")] | length')" 5 \
  "v1 still readable with its 5 approvals"
info "UI: $WEB/documents/$id"
finish
