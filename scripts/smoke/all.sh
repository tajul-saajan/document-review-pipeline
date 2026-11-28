#!/usr/bin/env bash
# Runs every scenario that doesn't wipe data or swap the worker's key, in order, and reports which
# failed. Skipped: fresh-stack.sh (wipes data), bad-key.sh (restarts the worker with a bad key),
# retry-race.sh (needs a failed document's id).
cd "$(dirname "$0")" || exit 1

failed=()
for scenario in upload-is-instant carry-over supersede no-text-pdf kill-worker restart-stack flush-redis no-duplicates; do
  ./"$scenario".sh || failed+=("$scenario")
done

echo
if [ ${#failed[@]} -eq 0 ]; then
  printf '\033[32mAll scenarios passed.\033[0m\n'
else
  printf '\033[31mFailed: %s\033[0m\n' "${failed[*]}"
  exit 1
fi
