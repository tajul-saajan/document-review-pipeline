#!/usr/bin/env bash
# 9. With an invalid API key the extraction ends visibly failed with a clear reason. The worker is
# then restored with the real key from .env (which is never changed), ready for Retry in the UI.
source "$(dirname "$0")/lib.sh"

bold "9. Bad API key → visibly failed with a clear reason (then retry in the UI)"
info "recreating the worker with an invalid key (your .env is not changed)"
# Interrupted midway, the worker must not be left with the bad key.
trap 'docker compose up -d worker >/dev/null 2>&1; exit 130' INT TERM
ANTHROPIC_API_KEY=sk-ant-invalid-smoke docker compose up -d worker >/dev/null 2>&1
sleep 3

id=$(upload invoice "$INVOICE" "Smoke: bad key")
check "$(wait_for "$id" "extracted|failed" 60)" failed "extraction failed"
info "reason: $(last_error "$id")"

info "restoring the worker with the key from .env"
docker compose up -d worker >/dev/null 2>&1
trap - INT TERM
info "Now show it in the UI and press Retry: $WEB/documents/$id"
info "(or: scripts/smoke/retry-race.sh $id)"
finish
