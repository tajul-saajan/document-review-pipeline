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
- Worker claims via conditional `UPDATE` (queued, or extracting with expired lease) → 0 rows ⇒ skip. Duplicate jobs harmless.
- Results (attempt row, values, carried reviews, status `extracted`) in one transaction; `UNIQUE(version_id, field)` as backstop.
- Errors → attempt `failed`, version `failed` + `last_error`.
- Reconciler (worker, startup + ~30s): re-enqueue `queued` and lease-expired `extracting` versions.

## Schema

To be written when `packages/db` is built. Draft: documents → document_versions (status, pdf, parsed_text, lease) → extraction_attempts (prompt, raw response) / extracted_values (UNIQUE version+field) → reviews (append-only, `carried_from_review_id`).
