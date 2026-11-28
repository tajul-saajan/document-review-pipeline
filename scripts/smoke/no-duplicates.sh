#!/usr/bin/env bash
# 10. An audit of everything in Postgres, best run after the other scenarios (which deliver the same
# version more than once: supersede, kill, restart, retry race): no version extracted twice, no
# values on versions that aren't extracted, nothing stuck in queued/extracting. The duplicate-values
# check can't fail while UNIQUE(version_id, field) exists; it's here as the brief's question asked
# directly. Counts the whole database, so in-flight uploads from elsewhere show as "stuck".
source "$(dirname "$0")/lib.sh"

bold "10. No duplicates or orphans anywhere (Postgres)"
check "$(sql "SELECT count(*) FROM (SELECT version_id, field FROM extracted_values GROUP BY 1,2 HAVING count(*)>1) d")" 0 \
  "duplicate (version, field) values"
check "$(sql "SELECT count(*) FROM (SELECT version_id FROM extraction_attempts WHERE outcome='succeeded' GROUP BY 1 HAVING count(*)>1) d")" 0 \
  "versions extracted more than once"
check "$(sql "SELECT count(*) FROM extracted_values x JOIN document_versions v ON v.id=x.version_id WHERE v.status<>'extracted'")" 0 \
  "values on non-extracted versions"
check "$(sql "SELECT count(*) FROM document_versions WHERE status IN ('queued','extracting')")" 0 \
  "versions stuck in queued/extracting"
info "totals: $(totals)"
sql "SELECT status||': '||count(*) FROM document_versions GROUP BY status ORDER BY 1" | sed 's/^/   /'
finish
