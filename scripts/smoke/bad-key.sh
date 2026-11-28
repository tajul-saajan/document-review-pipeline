#!/usr/bin/env bash
# 9. With an invalid API key the extraction ends visibly failed with a clear reason. The worker is
# then restored with the key compose resolves (your .env, or ANTHROPIC_API_KEY if exported in your
# shell), ready for Retry in the UI. .env is never changed.
source "$(dirname "$0")/lib.sh"
# However the script ends (Ctrl-C, terminal closed), the worker must not keep the bad key.
restore_worker_on_exit

bold "9. Bad API key → visibly failed with a clear reason (then retry in the UI)"
info "recreating the worker with an invalid key (your .env is not changed)"
ANTHROPIC_API_KEY=sk-ant-invalid-smoke docker compose up -d worker >/dev/null 2>&1
sleep 3

id=$(upload invoice "$INVOICE" "Smoke: bad key")
check "$(wait_for "$id" "extracted|failed" 60)" failed "extraction failed"
info "reason: $(last_error "$id")"

info "restoring the worker with its configured key"
docker compose up -d worker >/dev/null 2>&1
info "Now show it in the UI and press Retry: $WEB/documents/$id"
info "(or: scripts/smoke/retry-race.sh $id)"
finish
