# Decisions

Living log. Record each as: decision — choice — why — date. Move items from "Open" to the table when settled.
Feeds the README's "open decisions" section.

| Decision | Choice | Why | Date |
|---|---|---|---|
| Stack (mandated) | TS/Node API, React UI, Postgres, Redis queue (BullMQ), Turborepo on pnpm, docker compose | Brief | 2026-11-26 |
| API framework | Express + multer (upload) + zod (validation) | Familiarity; Fastify's advantages not decisive at this size | 2026-11-27 |
| Web | Vite + React SPA | No SSR/SEO need; less plumbing than Next.js | 2026-11-27 |
| ORM | Prisma | Brief allows; JD stack | 2026-11-27 |
| Monorepo layout | `apps/web`, `apps/api`, `apps/worker`, `packages/db`, `packages/core`, `packages/contracts` | See `docs/architecture.md` | 2026-11-27 |
| Separate api / worker apps | Two apps, one Dockerfile, two compose services | Compiler-enforced boundary (api can't import LLM/PDF code), separate deps, real kill-mid-extraction behaviour | 2026-11-27 |
| System of record | Postgres owns all state; Redis is delivery only | Redis loss must lose nothing; Postgres can regenerate the queue | 2026-11-27 |
| PDF storage | `bytea` in Postgres | Tiny files; no shared volume between api and worker; one durable store | 2026-11-27 |
| Parsed text | Stored per version | Evidence check + UI for version N must work after N+1 | 2026-11-27 |
| Correction model | Annotation: LLM value never overwritten; append-only reviews; effective value = latest correction ?? extracted | Provenance | 2026-11-27 |
| Progress categories | Mutually exclusive: pending / approved / corrected / carried over | Counts add up to total values | 2026-11-27 |
| Carry-over rule | Carry iff prev value had a review AND prev evidence (normalised) appears in new text AND new value == prev value. Gaps never carry | Position-independent; tolerant to quote-span drift; errs towards pending | 2026-11-27 |
| Short-quote ambiguity | Prompt asks for the full labelled line as evidence; not enforced in code | Good enough; a code rule breaks for normalised types (dates) | 2026-11-27 |
| Value format check | Value not matching its field type → gap `invalid_format` | Cheap extra hallucination defense | 2026-11-27 |
| Retry | Failed extraction retried **manually** only. Crash/flush recovery is automatic resumption, not retry. Cap: 3 lease-expired attempts → `failed` (`worker_crashed_repeatedly`) | One retry path; failures stay visible; "never stuck" even on crash loops | 2026-11-27 |
| UI refresh | Polling | Seconds-long jobs, one reviewer; streaming adds failure modes | 2026-11-27 |
| PDF parsing | `unpdf` (`extractText`, `mergePages: true`); its output stored as the version's text | Tested on all fixtures: clean text. `pdf-parse` 1.x fails (`bad XRef entry`); raw `pdfjs-dist` same output, more code | 2026-11-27 |
| LLM | Anthropic `@anthropic-ai/sdk`, model `claude-opus-5-5`, effort `medium` set explicitly, structured outputs (`output_config.format`, zod schema per document type): per field `value \| null`, `evidence` (full labelled line, verbatim), `not_found_reason` | Schema-guaranteed shape; core still verifies every quote. Citations rejected: incompatible with structured outputs and we'd validate anyway. ~$0.01–0.03 per extraction | 2026-11-27 |
| LLM refusal / SDK retries | `stop_reason: "refusal"` → failed attempt. SDK's default request retries (429/5xx) kept — distinct from our manual extraction retry | One failure model | 2026-11-27 |
| Cross-app contracts | Separate `packages/contracts` (DTOs, queue name + job payload), depends on `core` | Producer and consumer must share one definition (compiler-checked); not domain rules, so not in `core`; apps must not import apps | 2026-11-27 |
| Enumerations in TS | `const` objects (`DocumentType.Invoice`) + derived union type; no TS `enum` | Values arrive as plain strings (JSON, HTTP, DB, LLM) → no casts; same shape Prisma generates; erasable syntax; runtime list for zod | 2026-11-27 |
| Category columns | `documents.type`, `extracted_values.field_type` as `TEXT` (not `VARCHAR(n)`: identical storage in Postgres) | Open-ended sets; validated at every write boundary (zod on requests, seed on manifest, core on LLM output) | 2026-11-27 |
| State columns | Version status, review action, attempt outcome as Postgres enums; `core` mirrors them as `const` objects with a compile-time equality check in `db` | Closed state sets that always change with code; an invalid status would silently escape the reconciler ("stuck forever"); Prisma types catch typos at compile time | 2026-11-27 |
| Docs layout | `CLAUDE.md` lean index; living docs `docs/decisions.md`, `docs/architecture.md`, `docs/fixtures.md` with plain names | CLAUDE.md loads every session; living docs are edited, so no dated names | 2026-11-27 |

## Open

- New version during extraction: reject / queue / supersede (schema can allow `superseded`).
- Seed runs real extraction (needs API key) or fallback.
- Retry endpoint shape.
