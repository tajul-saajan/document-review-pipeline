# CLAUDE.md — Document Review Pipeline (Lomi Labs take-home)

Living source of truth for how we work on this repo. Update it when a decision is made, not after.

## What this is

Take-home for a Senior Full Stack Engineer role at Lomi Labs. PDF in → LLM extracts fields with
verbatim evidence → human reviews each value → re-extraction on a new version carries over reviews
whose evidence didn't change.

- Brief (frozen copy): `docs/assignment.md` — the root `README.md` will be replaced by our own README.
- Job description (frozen copy): `docs/jd.md`
- Fixtures: `fixtures/` (manifest, expected fields per type, 4 PDFs)
- Deadline: **Saturday 2026-11-28 23:59 UTC**. Budget: 15–18 hours, buffer kept on top.
- Session logs are submitted with the code; reasoning in the conversation is part of the deliverable.

## Working principles

- We are peers. Challenge ideas and assumptions in both directions; don't rubber-stamp.
- Priorities: **correctness → simplicity → maintainability**. No overengineering.
- Decisions rest on actual requirements and stated trade-offs. Separate *requirement* from *assumption*.
- Prioritise by impact: the behaviours the brief says it tests come first.
- Phases: understand → plan/prioritise → architecture → implement. Don't jump ahead.
- WSD standards (global CLAUDE.md) are guidance only here, not rules.
- Code changes via Edit/Write so they show as IDE diffs. Don't move/rename the provided files
  (`README.md`, `jd.md`, `fixtures/`) without asking.

## Requirements the brief says it tests (non-negotiable)

1. Upload returns immediately; never waits for the LLM.
2. Restart / killed container mid-extraction → completes or visibly retryable, never stuck.
3. Same version extracted twice → no duplicate values (retry, crash recovery, double submit).
4. LLM/parse failure → document visibly `failed` and retryable.
5. Redis `FLUSHALL` + restart → nothing visible lost, nothing stuck. Postgres is the system of record.
6. Evidence must appear verbatim in **that version's** parsed text, else stored as a gap (`value: null` + reason).
7. Not found → gap with reason, never a guess.
8. Invoice v2 upload → exactly the changed fields (`due_date`, `total_amount`) need re-review; rest carried over.
9. New version while previous still extracting → defined, documented behaviour.
10. `docker compose up` at root: everything starts, migrates, seeds v1 of each fixture.
11. Turborepo with real build/test/lint pipeline.

## Agreed scope (2026-11-27)

Smaller and reliable end to end beats broad with correctness compromises. Always keep something runnable (mock what isn't built yet).

- **P0 — invest most effort:** runnable `docker compose up` skeleton (migrate + seed) first; schema; durable extraction coordination (restart, kill, FLUSHALL, duplicates, failure as state); evidence validation; invoice v2 carry-over; concurrent-version policy; tests for these.
- **P1 — good enough:** the 5 endpoints + retry action; plain review UI; minimal Turborepo with real build/test/lint; prompt + raw response stored per extraction; README.
- **Simplify:** polling (no streaming); store parsed text per version; one LLM provider; no auth; single-page text PDFs; highlighting only if trivial.
- **Out of scope (state in README):** deployment, auth/multi-tenancy, OCR, chunking, pagination/search, streaming, observability stack, CI workflow, Python worker, delete/edit documents.

## Known fixture traps

- Parsed text has padded columns and mid-phrase line breaks → evidence match needs whitespace normalisation (and nothing looser than we can defend).
- `MERIDIAN OFFICE SUPPLIES LLC` is upper-case; an LLM may re-case it → must fail verbatim check, not pass silently.
- Invoice v2 repeats `2025-09-14` in a new paragraph, inserts lines, and changes non-field items (terms, line items, subtotal, tax).
- Lease: `lease_start` is "March 1, 2025" (quote ≠ normalised value); late charge $75 near rent.
- Market report: `median_household_income` is absent (expected gap); distractors 4.9% vs 4.2%, $2,540 (2BR) vs $1,985 (1BR), "toward 3%" vs 3.8%.

## Decisions

Record each as: decision — why — date.

| Decision | Choice | Why | Date |
|---|---|---|---|
| Stack (mandated) | TS/Node API, React UI, Postgres, Redis queue (BullMQ), Turborepo on pnpm, docker compose | Brief | 2026-11-26 |
| API framework | Express + multer (upload) + zod (validation) | Familiarity; Fastify's advantages not decisive at this size | 2026-11-27 |
| Web | Vite + React SPA | No SSR/SEO need; less plumbing than Next.js | 2026-11-27 |
| ORM | Prisma | Brief allows; JD stack | 2026-11-27 |
| Monorepo layout | `apps/web`, `apps/api`, `apps/worker`, `packages/db`, `packages/core` | See "Architecture" below | 2026-11-27 |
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

## Architecture

### `packages/core` — domain rules, no I/O
No DB, network, fs or `process.env`; only runtime dep is zod. Apps orchestrate side effects; core decides correctness.

- `fields.ts` — document types + expected fields (typed copy of `fixtures/expected-fields.json`).
- `prompt.ts` — builds the extraction request (system, user, structured-output schema).
- `evidence.ts` — normalise (whitespace runs incl. newlines → one space; unify curly quotes/dashes; case-sensitive); `findEvidence(text, quote) → {start,end} | null` in original offsets.
- `extraction.ts` — raw LLM output → one value-or-gap per expected field. Gap reasons: `not_found`, `evidence_not_in_text`, `not_returned`, `invalid_format`. Malformed output throws → worker records failed attempt.
- `carry-over.ts` — `decideCarryOver(prev, next, nextText)`.
- `progress.ts` — classify + count values.
- `types.ts` — statuses, API DTOs (web imports type-only), queue name + job payload type.

Not in core: Prisma queries (`db`), HTTP + enqueue (`api`), BullMQ, LLM client, PDF parsing, reconciler (`worker`). Core is not a utils dump: domain rules only.

### Extraction coordination
- Upload: transaction inserts version (`queued`) + PDF → after commit, enqueue with `jobId = versionId`.
- Worker claims via conditional `UPDATE` (queued, or extracting with expired lease) → 0 rows ⇒ skip. Duplicate jobs harmless.
- Results (attempt row, values, carried reviews, status `extracted`) in one transaction; `UNIQUE(version_id, field)` as backstop.
- Errors → attempt `failed`, version `failed` + `last_error`.
- Reconciler (worker, startup + ~30s): re-enqueue `queued` and lease-expired `extracting` versions.

## Open decisions

- New version during extraction: reject / queue / supersede (schema can allow `superseded`).
- Seed runs real extraction (needs API key) or fallback.
- Retry endpoint shape.
- PDF parsing library (validate text output on fixtures first).
- LLM provider / model.

## Conventions

- Conventional Commits with scope: `type(scope): message` (e.g. `chore(ai-integration): ...`). No Claude attribution in commits or PRs.
- Tests are written from requirements/behaviour, not implementation.

## Agents (`.claude/agents/`)

| Agent | Use when | Reads |
|---|---|---|
| `code-reviewer` | After a meaningful change, before commit | diff, this file |
| `test-agent` | Writing tests for a requirement | `docs/assignment.md`, this file, public interfaces |
| `evaluator` | Milestones / before submission — requirements, correctness, scope vs the brief | `docs/assignment.md`, repo |

Give reviewers the code and the requirement, not our conclusions — an agent handed a hypothesis tends to confirm it.
