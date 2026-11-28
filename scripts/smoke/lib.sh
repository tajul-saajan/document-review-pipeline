#!/usr/bin/env bash
# Shared helpers for the smoke scenarios in this directory. Sourced, not run.
# Each scenario script runs against the running compose stack with real Claude calls (~$0.02 per
# extraction). Needs docker compose v2, curl and jq (column optional, for aligned tables).

set -uo pipefail

# Scenarios use repo-relative fixture paths, so always run from the repo root.
cd "$(dirname "${BASH_SOURCE[0]}")/../.." || exit 1

for tool in docker curl jq; do
  command -v "$tool" >/dev/null || {
    echo "smoke: '$tool' is required" >&2
    exit 2
  }
done

# The published ports come from compose, so host-port overrides in .env are respected.
published() { docker compose port "$1" "$2" 2>/dev/null | sed -E 's/^(0\.0\.0\.0|\[::\])/localhost/'; }
API="${API_URL:-http://$(published api 3000)}"
WEB="${WEB_URL:-http://$(published web 8080)}"
if ! curl -sf -o /dev/null "$API/documents"; then
  echo "smoke: the API isn't answering at $API — is the stack up? (docker compose up -d)" >&2
  [ "$(basename "$0")" = fresh-stack.sh ] || exit 2
fi
INVOICE=fixtures/documents/invoice-001.pdf
INVOICE_V2=fixtures/documents/invoice-001.v2.pdf
FAILURES=0

bold() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
info() { printf '   %s\n' "$*"; }
pass() { printf '   \033[32mPASS\033[0m %s\n' "$*"; }
fail() {
  printf '   \033[31mFAIL\033[0m %s\n' "$*"
  FAILURES=$((FAILURES + 1))
}
check() { if [ "$1" = "$2" ]; then pass "$3 ($1)"; else fail "$3: expected '$2', got '$1'"; fi; }

# Prints the summary line and exits non-zero if any check failed.
finish() {
  echo
  if [ "$FAILURES" -eq 0 ]; then
    printf '\033[32mAll checks passed.\033[0m\n'
  else
    printf '\033[31m%s check(s) failed.\033[0m\n' "$FAILURES"
    exit 1
  fi
}

# Uses the Postgres container's own credentials, whatever .env set them to.
sql() { docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -c "$1"' _ "$1" 2>/dev/null; }
now() { date +%s; }
since() { echo "$(($(now) - $1))s"; }

status() { curl -s "$API/documents/$1/progress" | jq -r '.status // empty'; }

# Uploads a new document (type, file, title); prints its id.
upload() { curl -s --form-string "type=$1" --form-string "title=$3" -F "file=@$2" "$API/documents" | jq -r .id; }
# Uploads a new version (document id, file); prints the HTTP status.
new_version() { curl -s -o /dev/null -w '%{http_code}' -F "file=@$2" "$API/documents/$1/versions"; }
retry() { curl -s -o /dev/null -w '%{http_code}' -X POST "$API/documents/$1/retry"; }
last_error() { curl -s "$API/documents/$1" | jq -r .version.lastError; }

# Waits until the document's current version reaches one of the given statuses (regex).
wait_for() {
  local id=$1 want=$2 timeout=${3:-120} start st
  start=$(now)
  while [ $(($(now) - start)) -lt "$timeout" ]; do
    st=$(status "$id")
    if [[ "$st" =~ ^($want)$ ]]; then
      echo "$st"
      return 0
    fi
    sleep 0.2
  done
  echo "timeout($(status "$id"))"
  return 1
}

# Stops the scenario early when its setup extraction didn't succeed, rather than failing later
# checks with a confusing message.
require_extracted() {
  local st
  st=$(wait_for "$1" "extracted|failed" 120)
  if [ "$st" != extracted ]; then
    fail "setup: $2 ended '$st' ($(last_error "$1"))"
    finish
  fi
}

# Uploads an invoice and returns once its extraction has started, so the next step lands mid-run.
upload_and_catch_extracting() {
  local id
  id=$(upload invoice "$INVOICE" "$1")
  if ! wait_for "$id" "extracting" 30 >/dev/null; then
    local st
    st=$(status "$id")
    case "$st" in
      failed) echo "never saw $id extracting: it failed straight away ($(last_error "$id"))" >&2 ;;
      extracted) echo "never saw $id extracting: it finished too fast to catch; run it again" >&2 ;;
      *) echo "never saw $id extracting (status: $st); is the worker running?" >&2 ;;
    esac
    return 1
  fi
  echo "$id"
}

version_id() { sql "SELECT id FROM document_versions WHERE document_id='$1' AND version_no=$2"; }
attempts_of() { sql "SELECT attempts FROM document_versions WHERE document_id='$1' ORDER BY version_no DESC LIMIT 1"; }

# Waits until the worker logs a line containing the given text.
wait_for_log() {
  local text=$1 timeout=${2:-90} start
  start=$(now)
  while [ $(($(now) - start)) -lt "$timeout" ]; do
    docker compose logs worker 2>/dev/null | grep -qF "$text" && return 0
    sleep 1
  done
  return 1
}

# For scenarios that stop or reconfigure the worker: however the script ends (finished, Ctrl-C,
# terminal closed), the worker is brought back as compose defines it.
restore_worker_on_exit() {
  trap 'docker compose up -d worker >/dev/null 2>&1' EXIT
  trap 'exit 130' INT TERM HUP
}

# Tab-separated rows → aligned columns when `column` is installed, as-is otherwise.
table() { if command -v column >/dev/null; then column -t -s $'\t'; else cat; fi; }

version_row() { sql "SELECT status||' attempts='||attempts FROM document_versions WHERE document_id='$1' ORDER BY version_no DESC LIMIT 1"; }

# Follows the latest version's status/attempts in Postgres until it settles, printing changes.
# Sets LAST_STATUS (extracted | failed | timeout).
LAST_STATUS=""
follow() {
  local id=$1 start=$2 timeout=${3:-180} row prev=""
  LAST_STATUS=timeout
  while [ $(($(now) - start)) -lt "$timeout" ]; do
    row=$(version_row "$id")
    if [ -n "$row" ] && [ "$row" != "$prev" ]; then
      info "t+$(since "$start") $row"
      prev=$row
    fi
    case "$row" in extracted* | failed*)
      LAST_STATUS=${row%% *}
      return 0
      ;;
    esac
    sleep 0.5
  done
}

totals() {
  sql "SELECT (SELECT count(*) FROM documents)||' docs, '||(SELECT count(*) FROM document_versions)||' versions, '||(SELECT count(*) FROM extracted_values)||' values, '||(SELECT count(*) FROM reviews)||' reviews'"
}

attempt_count() {
  sql "SELECT count(*) FROM extraction_attempts a JOIN document_versions v ON v.id=a.version_id WHERE v.document_id='$1'${2:+ AND a.outcome='$2'}"
}
