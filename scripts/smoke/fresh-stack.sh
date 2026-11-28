#!/usr/bin/env bash
# 1. Clean start: wipes local data, rebuilds the stack, checks v1 of each fixture is extracted.
# Asks for confirmation unless CONFIRM=yes.
source "$(dirname "$0")/lib.sh"

bold "1. Clean start: down -v, up --build (WIPES local data)"
if [ "${CONFIRM:-}" != "yes" ]; then
  read -r -p "   This deletes all local documents and reviews. Type 'yes' to continue: " answer
  if [ "$answer" != yes ]; then
    info "skipped"
    exit 0
  fi
fi

docker compose down -v >/dev/null 2>&1
start=$(now)
if ! docker compose up --build -d >/dev/null 2>&1; then
  fail "docker compose up failed"
  finish
fi
info "stack up after $(since "$start")"
# The stack may have been down when lib.sh looked the ports up.
API="${API_URL:-http://$(published api 3000)}"
WEB="${WEB_URL:-http://$(published web 8080)}"
docker compose logs setup 2>&1 | grep -E "migrations have been|seeded" | sed 's/^/   /'
for id in doc-invoice-001 doc-lease-001 doc-report-001; do
  check "$(wait_for "$id" "extracted|failed" 120)" extracted "$id extracted"
done
info "UI: $WEB"
finish
