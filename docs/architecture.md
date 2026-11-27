# Architecture

Living document. The _why_ behind each choice is in `docs/decisions.md`.

## Monorepo layout (pnpm + Turborepo)

```
apps/
  web/      Vite + React SPA (review UI)
  api/      Express HTTP API — validates, persists, enqueues; never calls the LLM
  worker/   BullMQ worker — parse → LLM → validate → persist; runs the reconciler
packages/
  db/         Prisma schema, migrations, client, seed
  core/       Domain rules, no I/O
  contracts/  Cross-app contracts: HTTP DTOs (api → web), queue name + job payload (api/worker)
  testing/    Test-only (devDependency): Testcontainers global setup, test Prisma/Redis clients,
              table reset, fixtures, waitFor. Scenario builders stay in each app's tests.
```

Dependency direction: `contracts → core` (DTOs reference domain types); apps → `contracts`, `core`, `db`. Apps never import other apps; `web` only imports types.

## `apps/api` — layers

```
src/
  main.ts            composition root: config, Prisma, queue, wiring, listen
  app.ts             express app from injected deps (tests build it against a test DB)
  config.ts
  documents/         controller.ts → service.ts → repository.ts
```

Controller: parse/validate, map results and errors to HTTP. Service: business rules, transactions, enqueue after commit; returns DTOs. Repository: named queries; methods accept an optional transaction client.

## `packages/core` — domain rules, no I/O

No DB, network, fs or `process.env`; only runtime dep is zod. Apps orchestrate side effects; core decides correctness.

- `fields.ts` — document types + expected fields (typed copy of `fixtures/expected-fields.json`).
- `prompt.ts` — builds the extraction request (system, user, structured-output schema).
- `evidence.ts` — normalise (whitespace runs incl. newlines → one space; unify curly quotes/dashes; case-sensitive); `findEvidence(text, quote) → {start,end} | null` in original offsets.
- `extraction.ts` — raw LLM output → one value-or-gap per expected field. Gap reasons: `not_found`, `evidence_not_in_text`, `not_returned`, `invalid_format`. Malformed output throws → worker records failed attempt.
- `carry-over.ts` — `decideCarryOver(prev, next, nextText)`.
- `progress.ts` — classify + count values.
- `types.ts` — version status (domain state).

Not in core: Prisma queries (`db`), HTTP + enqueue (`api`), BullMQ, LLM client, PDF parsing, reconciler (`worker`), DTOs and queue contract (`contracts`). Core is not a utils dump: domain rules only.

## Extraction coordination

- Upload: transaction inserts version (`queued`) + PDF → after commit, enqueue with `jobId = versionId`.
- Worker claims via conditional `UPDATE` (queued, or extracting with expired lease below the attempt cap) → 0 rows ⇒ skip. Duplicate jobs harmless. The claim sets a fresh `claim_token`.
- While running, the worker renews its lease every `LEASE_MS / 3` (30s lease). Renewal and both terminal writes (`markExtracted`, `markFailed`) match on `claim_token`, so a run whose lease expired and was reclaimed can't overwrite the run that reclaimed it.
- Results (version status, attempt row, values, carried reviews) in one transaction; `UNIQUE(version_id, field)` as backstop.
- Errors → version `failed` + `last_error` first, then the attempt row, in one transaction (a fenced-out run records nothing).
- Reconciler (worker, startup + every 10s): marks expired leases at the cap `failed`; re-enqueues `queued` and reclaimable versions. Both derive from one expired-lease condition so every expired lease matches exactly one branch. Reclaims are enqueued as `jobId = <versionId>-attempt-<n>`: a killed worker's job stays `active` in Redis until BullMQ's stalled check frees it (up to ~60s with the defaults), and an equal id would be dropped until then. The leftover job is harmless (its claim matches nothing).
- Worst-case recovery after a crash: `LEASE_MS + RECONCILE_INTERVAL_MS` ≈ 40s, whether or not Redis survived; BullMQ's stall timing plays no part. A plain `docker compose restart` lets in-flight jobs finish (60s stop grace period).
- BullMQ `error` events are logged, not fatal: ioredis reconnects on its own.

## Schema

`packages/db/prisma/schema.prisma`. documents → document_versions (status, pdf, parsed_text, lease, claim_token, attempts) → extraction_attempts (prompt, raw response) / extracted_values (UNIQUE version+field) → reviews (append-only, `carried_from_review_id`).
