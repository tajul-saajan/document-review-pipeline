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
  errors.ts          HttpError + error middleware (ZodError → 422, Prisma P2002 → 409, …)
  queue.ts           ExtractionQueue: enqueue after commit, time-boxed, never throws
  documents/         controller.ts → service.ts → repository.ts, mappers.ts (rows → DTOs)
  values/            controller.ts → service.ts → repository.ts (POST /values/:id/review)
```

Controller: parse/validate, map results and errors to HTTP. Service: business rules, transactions, enqueue after commit; returns DTOs. Repository: named queries; methods accept an optional transaction client.

## `apps/worker`

```
src/
  main.ts            composition root: BullMQ Worker, reconciler, graceful shutdown
  config.ts
  extraction/
    service.ts       claim → parse → LLM → validate → fenced transaction (values, carry-over)
    repository.ts    claim, lease renewal, terminal writes, reclaim/crash-loop queries
    reconciler.ts    rebuilds the queue from Postgres (start-up + every 10s)
    llm.ts           ClaudeExtractor / MissingKeyExtractor; failures carry prompt + response
    pdf.ts           unpdf text extraction
```

## `packages/core` — domain rules, no I/O

No DB, network, fs or `process.env`; only runtime dep is zod. Apps orchestrate side effects; core decides correctness.

- `fields.ts` — document types + expected fields (typed copy of `fixtures/expected-fields.json`).
- `prompt.ts` — builds the extraction request (system, user, structured-output schema).
- `evidence.ts` — normalise (whitespace runs incl. newlines → one space; unify curly quotes/dashes; case-sensitive); `findEvidence(text, quote) → {start, end, text} | null` in original offsets (`text` is the document's own wording, stored as the evidence).
- `values.ts` — canonical value formats per field type; `canonicalFromSource` reads the printed value (digits and decimal places kept, grouping understood, unambiguous dates only).
- `currency.ts` — `isCurrencyEvidenced`: ISO code or a symbol consistent with it in the quote.
- `extraction.ts` — raw LLM output → one value-or-gap per expected field. Gap reasons: `not_returned`, `not_found`, `evidence_not_in_text`, `invalid_format`, `value_not_in_evidence`, `currency_not_in_evidence`. Malformed output throws → worker records failed attempt.
- `carry-over.ts` — `decideCarryOver(prev, next, nextText)`.
- `progress.ts` — `countProgress`: pending / approved / corrected / carried-over counts.
- `types.ts` — version status, review action, review state, and `reviewState(latestReview)`.

Not in core: Prisma queries (`db`), HTTP + enqueue (`api`), BullMQ, LLM client, PDF parsing, reconciler (`worker`), DTOs and queue contract (`contracts`). Core is not a utils dump: domain rules only.

## Extraction coordination

- Upload: transaction inserts version (`queued`) + PDF → after commit, enqueue with `jobId = versionId`.
- Worker claims via conditional `UPDATE` (queued, or extracting with expired lease below the attempt cap) → 0 rows ⇒ skip. Duplicate jobs harmless. The claim sets a fresh `claim_token`.
- While running, the worker renews its lease every `LEASE_MS / 3` (30s lease). Renewal and both terminal writes (`markExtracted`, `markFailed`) match on `claim_token`, so a run whose lease expired and was reclaimed can't overwrite the run that reclaimed it.
- Results (version status, attempt row, values, carried reviews) in one transaction; `UNIQUE(version_id, field)` as backstop.
- Errors → version `failed` + `last_error` first, then the attempt row, in one transaction (a fenced-out run records nothing).
- Reconciler (worker, startup + every 10s): marks expired leases at the cap `failed`; re-enqueues `queued` and reclaimable versions. Both derive from one expired-lease condition so every expired lease matches exactly one branch. Reclaims are enqueued as `jobId = <versionId>-attempt-<n>`: a killed worker's job stays `active` in Redis until BullMQ's stalled check frees it (up to ~60s with the defaults), and an equal id would be dropped until then. The leftover job is harmless (its claim matches nothing).
- Worst-case recovery after a crash: `LEASE_MS + RECONCILE_INTERVAL_MS` ≈ 40s, whether or not Redis survived; BullMQ's stall timing plays no part. `docker compose restart worker` lets in-flight jobs finish (60s stop grace period). A whole-stack `docker compose restart` restarts Postgres under the draining worker: the run's next write fails with a lost connection (Prisma P1017). Errors meaning the database was unreachable (`isDatabaseUnavailable`: P1001, P1002, P1008, P1017, P2024, initialization errors) skip the failure write, so the version stays `extracting`, its lease expires and the reconciler reclaims it (one more LLM call; the attempt cap still bounds repeated drops). Any other error marks the version `failed`.
- BullMQ `error` events are logged, not fatal: ioredis reconnects on its own.

## Schema

`packages/db/prisma/schema.prisma`. documents → document_versions (status, pdf, parsed_text, lease, claim_token, attempts, last_error) → extraction_attempts (model, prompt, raw response, error) / extracted_values (value, source_text, currency, evidence + offsets, gap_reason + gap_detail; UNIQUE version+field) → reviews (append-only, ordered by `seq`; corrected value + currency, note, `carried_from_review_id`).
