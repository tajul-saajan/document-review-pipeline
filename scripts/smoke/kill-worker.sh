#!/usr/bin/env bash
# 6. Kill the worker mid-extraction and start it again: the version is reclaimed once its lease
# expires (~40s worst case) and extracted, and the killed run leaves nothing behind.
source "$(dirname "$0")/lib.sh"

bold "6. Worker killed mid-extraction → reclaimed within ~40s"
if ! id=$(upload_and_catch_extracting "Smoke: kill worker"); then
  fail "could not catch it mid-extraction"
  finish
fi
info "status before kill: $(status "$id")"
docker compose kill worker >/dev/null 2>&1
start=$(now)
docker compose up -d worker >/dev/null 2>&1
info "worker killed and started again"
follow "$id" "$start" 120
check "$LAST_STATUS" extracted "recovered after t+$(since "$start")"
check "$(attempt_count "$id")" 1 "one attempt row (the killed run wrote nothing)"
finish
