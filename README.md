# Document Review Pipeline

PDFs go in, Claude extracts each document type's fields **with the exact passage each value came
from**, and a human approves or corrects every value. When a revised PDF arrives, every review
whose evidence didn't change is carried over, so the reviewer only re-checks what changed.

The brief: [`docs/assignment.md`](docs/assignment.md). Every decision with its alternatives:
[`docs/decisions.md`](docs/decisions.md). Sequence diagrams for upload, extraction, review, new
versions and recovery: [`docs/flows.md`](docs/flows.md).

The Claude Code session that built this is in a
[public gist](https://gist.github.com/tajul-saajan/e5881ed4f90a64391dc16fd1f3b7a6c1) (one JSONL
file, about 32 MB, so GitHub only offers it as **Raw**). The submission links a Google Drive copy
because uploading through GitHub's web UI kept failing; the gist was created afterwards with the
`gh` CLI.

## Run it

Needs Docker and an Anthropic API key:

```sh
cp .env.example .env          # set ANTHROPIC_API_KEY
docker compose up --build
```

This starts Postgres, Redis, `setup` (migrations + seed v1 of the three fixtures, then exits), the
`api` (:3100), the `worker` and the `web` UI on **http://localhost:5173**. Without a key
everything still starts; extractions fail visibly and can be retried once the key is set and the
worker recreated (`docker compose up -d worker` — a plain `restart` keeps the old environment).

**What the key needs.** A first-party Anthropic API key (console.anthropic.com) with credit; not
Bedrock or Vertex. A full walkthrough costs a few cents. The worker uses:

- model `claude-opus-5-5` (change with `LLM_MODEL`, e.g. `claude-sonnet-5-5`; only Opus was run on
  the fixtures);
- structured outputs (generally available), for the JSON schema;
- the server-side refusal fallback, a public beta (`server-side-fallback-2026-07-01`), so a
  false-positive safety decline is retried on another model instead of failing. Set
  `LLM_FALLBACKS=off` if your account rejects it.

If the key is the problem, the document shows `failed` with the API's reason and what to change
(e.g. "Anthropic rejected the API key: invalid x-api-key. Check ANTHROPIC_API_KEY.").

### What to click first

1. Open http://localhost:5173. The three documents go `Queued → Extracting → Extracted` in a few
   seconds.
2. Open **Invoice — Meridian Office Supplies**: each value beside its quote, quotes highlighted in
   the text. **Approve** all five.
3. **Upload new version** → `fixtures/documents/invoice-001.v2.pdf`. It returns at once.
4. v2 shows **exactly two values to review** — `due_date` and `total_amount`, each with "Changed —
   was … in v1 (approved)". The other three are **Carried over**. v1 stays viewable, read-only.
5. The **market report**'s `median_household_income` is a **gap with a reason**, not a guess.
   **Confirm not in document** settles it; **Enter value** fills it in if the reviewer finds it.

### Try the failure modes

`scripts/smoke/` replays each scenario against the running stack, catching the extraction mid-run
where the timing matters, and prints what it expected, what happened (with timings) and
PASS/FAIL. Each uploads its own documents and calls Claude for real (~$0.02 per extraction). Needs
docker compose v2, `curl` and `jq` (`column` optional); run from anywhere, with the stack up, and
don't upload anything else meanwhile (some checks count the whole database).

```sh
scripts/smoke/all.sh                # everything below except the clean start, bad key and retry race; 3–5 min
scripts/smoke/upload-is-instant.sh  # POST /documents returns before extraction (~0.03s)
scripts/smoke/carry-over.sh         # invoice v2: exactly due_date + total_amount pending, 3 carried
scripts/smoke/supersede.sh          # new version while the previous extracts: old run fenced out, superseded
scripts/smoke/no-text-pdf.sh        # parse failure (PDF with no text): visibly failed, retryable, no LLM call
scripts/smoke/kill-worker.sh        # kill the worker mid-extraction: reclaimed and extracted ≤ ~40s
scripts/smoke/restart-stack.sh      # docker compose restart mid-extraction: recovers on its own
scripts/smoke/flush-redis.sh        # FLUSHALL with a queued job, then mid-extraction + restart: nothing lost
scripts/smoke/bad-key.sh            # invalid API key: visibly failed with the reason (.env untouched)
scripts/smoke/retry-race.sh <docId> # two retries at once on a failed document: one 202, one 409
scripts/smoke/no-duplicates.sh      # audit: nothing extracted twice, no orphan values, nothing stuck
CONFIRM=yes scripts/smoke/fresh-stack.sh  # WIPES local data: down -v, up --build, seed, extract
```

Scripts that stop or reconfigure the worker restore it however they end. If one that restarts the
stack is interrupted, bring it back with `docker compose up -d`.

A failed extraction has a **Retry** button (`POST /documents/:id/retry`). Endpoints live in
`apps/api/src/*/controller.ts`.

### Develop

```sh
pnpm install
pnpm turbo run build typecheck lint test   # tests start their own Postgres/Redis (Testcontainers)
pnpm --filter @lomi/web dev                # UI on :5173 against the API on :3100
```

Pre-commit runs Prettier + ESLint; pre-push runs `typecheck` and `test`. CI
(`.github/workflows/ci.yml`) runs the format check and the full turbo pipeline on every push and
pull request to `main`, and builds the compose images in parallel.

## Monorepo layout

pnpm workspaces + Turborepo; `build`, `typecheck`, `lint` and `test` all depend on `^build`.

```
apps/
  api/        HTTP: validate, persist, enqueue. Never calls the LLM.
  worker/     Claim → parse PDF → Claude → validate → persist; reconciler.
  web/        Vite + React review UI (nginx in compose, proxies /api — same origin, no CORS).
packages/
  core/       Domain rules, no I/O: fields, evidence matching, value parsing, carry-over, progress.
  contracts/  What crosses process boundaries: HTTP DTOs, queue name + job payload.
  db/         Prisma schema, migrations, client, seed.
  testing/    Test-only: Testcontainers setup, test clients, fixtures.
```

- **API and worker are separate processes** so an upload physically can't wait for the LLM.
- **`core` has no I/O**: the rules the brief tests are plain functions, unit-tested against the
  real fixture texts and shared by worker, API and UI (the UI checks a correction's format with
  the same function the API uses).
- **`contracts` is not `core`**: DTOs and job payloads are agreements between processes, not
  domain rules. Apps never import apps.

## Schema

```
documents 1─* document_versions 1─* extracted_values 1─* reviews ─ carried_from_review_id → reviews
                               └─* extraction_attempts
```

- **`document_versions`**: one per uploaded PDF — the PDF, **its own parsed text**, status
  (`queued | extracting | extracted | failed | superseded`) and the coordination columns (lease,
  claim token, attempts, last error). Version N's evidence is always checked and highlighted
  against exactly the text its extraction saw, even after N+1 exists.
- **`extracted_values`**: one per (version, field), `UNIQUE(version_id, field)` — the idempotency
  backstop for any second run. A gap is a row with `value = null` + `gap_reason`, so it's listed,
  reviewed and counted. `value` is canonical (`5230.29`) for comparison; `source_text` is as
  printed (`$5,230.29`); evidence offsets drive highlighting.
- **`reviews`**: **append-only annotations**. A correction sits beside the extracted value, never
  overwrites it, so the model's reading stays as provenance. The latest review (highest `seq`) is
  in force. A carried review is a new row on the new value, pointing at its source review.
- **`extraction_attempts`**: model, prompt, raw response and error for every run. To inspect
  them (the latest attempt's prompt and Claude's full response):

  ```sh
  docker compose exec postgres psql -U lomi -d lomi -c \
    "SELECT d.title, v.version_no, a.outcome, a.error, a.prompt, jsonb_pretty(a.raw_response)
     FROM extraction_attempts a JOIN document_versions v ON v.id = a.version_id
     JOIN documents d ON d.id = v.document_id ORDER BY a.started_at DESC LIMIT 1"
  ```

Nothing is deleted; earlier versions stay queryable (`GET /documents/:id?version=1`).

## How extraction is coordinated

**Redis delivers work; Postgres decides it.** Redis only ever holds "look at version X"
(`jobId = versionId`) and can be flushed at any time. Status, leases, values, reviews and attempt
logs are in Postgres. Step by step, as sequence diagrams: [`docs/flows.md`](docs/flows.md).

1. **Upload** commits the version as `queued`, then enqueues — a fast path that is skipped, never
   failing the request, if Redis is down.
2. **Claim**: a conditional `UPDATE` (queued, or lease expired and under 3 attempts) sets a 30s
   lease and a fresh claim token. Zero rows updated → skip, so duplicate jobs are harmless.
3. **Renew** the lease every 10s during the LLM call.
4. **Finish** in one transaction fenced by the claim token: status, attempt row, values and carried
   reviews commit together. A run that lost its claim writes nothing.
5. **Reconciler** (worker start-up + every 10s) re-enqueues anything queued or with an expired
   lease, **from Postgres** — which is what makes Redis disposable.

### A version's lifecycle

Every scenario is a move between these five statuses, all stored in Postgres. No status waits on
Redis, and every path ends in `extracted`, `failed` (retryable) or `superseded`; nothing stays
`extracting`.

```mermaid
stateDiagram-v2
    direction LR
    [*] --> queued: upload
    queued --> queued: Redis lost, reconciler re-enqueues
    queued --> extracting: worker claims
    extracting --> extracted: values saved
    extracting --> failed: LLM or parse error
    extracting --> extracting: worker died, lease reclaimed
    extracting --> failed: 3rd crash
    failed --> queued: Retry
    queued --> superseded: newer version
    extracting --> superseded: newer version
    extracted --> [*]
    superseded --> [*]
```

Retry applies to the current version only. A superseded run is fenced out by its claim token and
stores nothing. A failure keeps the error, prompt and raw response; after three crashed attempts
the error is `worker_crashed_repeatedly`.

Other scenarios:

| When…                        | Then                                                                         |
| ---------------------------- | ---------------------------------------------------------------------------- |
| Same version delivered twice | Second claim matches nothing; `UNIQUE(version_id, field)` as backstop        |
| `docker compose restart worker` | Worker finishes in-flight jobs first (60s grace period)                   |
| `docker compose restart` (whole stack) | Postgres restarts under the draining worker, so an in-flight run loses its connection. That isn't treated as a failure of the document: the version stays `extracting`, is reclaimed after its lease (~40s) and extracted, at the cost of one more LLM call. Nothing is lost or stuck |
| Worker killed                | Recovery takes at worst lease + reconcile interval ≈ 40s                     |
| A newer version is uploaded  | An `extracted` or `failed` older version stays as it is, viewable read-only  |
| Postgres down                | API requests fail with 500; an upload stores nothing, so it's simply retried. A job delivered meanwhile fails its claim and is dropped; the version is untouched and the reconciler re-enqueues it once Postgres is back |
| Postgres down mid-extraction | The result can't be saved and the job ends; the version stays `extracting` until its lease expires, then it's reclaimed and re-run (one more LLM call) |

Once started, the API and worker keep running while Postgres or Redis is down, and recover
without a restart.

## Evidence and "unchanged"

**Evidence must be verbatim.** For each field Claude returns the value, the passage and the value
as printed. Core accepts it only if the passage is in **this version's** text (whitespace and
typographic quotes normalised, case exact), the printed value is inside the passage and reads as
the same canonical value, and a money value's currency is shown there. Anything else is stored as
a gap with its reason (`evidence_not_in_text`, `value_not_in_evidence`, `not_found`, …).

**"Unchanged"**: a review carries from the latest earlier _extracted_ version (superseded and
failed versions are skipped) only if neither value is a gap, **the old quote still appears
verbatim in the new text**, and the new extraction reads the same value and currency. Comparing
the old quote with the new text — not positions — survives text shifting: invoice v2 inserts lines
and repeats `2025-09-14` elsewhere, yet `Issue Date: 2025-09-14` still matches, while
`Due Date: 2025-10-14` is gone, so `due_date` returns to pending. Ties go to pending: a needless
re-review costs a click; a wrongly carried review is a silent error.

## Decisions the brief left open

| Decision                         | Choice                                                                                    | Why                                                                  |
| -------------------------------- | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Correction: replace or annotate  | **Annotate** (append-only reviews)                                                        | Keeps the model's reading and full history                           |
| New version during extraction    | **Supersede**: always accepted; the unfinished one becomes `superseded`, its run fenced out | Nobody should review an outdated version                             |
| What "unchanged" means           | Old quote verbatim in new text + same value                                               | Robust to shifted text; errs to pending                              |
| Store or re-parse text           | **Store** per version                                                                     | vN always validated against vN's text                                |
| UI refresh                       | **Poll** every 2s, only while something is in flight                                      | Jobs take seconds; push adds failure modes for no gain               |
| Retry                            | **Manual**, failed current version only; crash recovery is automatic                      | Failures stay visible                                                |
| LLM                              | Claude Opus 5.5, structured output from core's schema                                     | Guaranteed shape; core still verifies. ≈ $0.02 per page              |

## Cut for time, and what's next

Cut: auth and multiple reviewers, OCR (a PDF with no text layer fails with "no extractable text"
rather than calling the LLM), chunking long documents, pagination/search, observability,
deployment, editing/deleting documents, browser/E2E tests (UI logic sits in tested helpers;
behaviour is covered by API integration tests), hardened container images.

Next: running `scripts/smoke` in CI against a compose stack (needs an API key secret and a budget);
reviewer identity and a conflict check on concurrent reviews; a defence against wrong-field
attribution (below); allowing review of the latest extracted version when every newer one failed;
ignoring an upload identical to the newest version (compare bytes under the existing document
lock); a deadline per extraction run (the lease is renewed for as long as the run is pending, so a
parse that never settles would keep its version `extracting`); structured logs and extraction
metrics.

## At 10,000 documents

- PDFs into object storage instead of `bytea`.
- Cursor pagination and status/needs-review filters on the list (progress is already one query
  per page, not per document).
- A partial index on `lease_expires_at WHERE status = 'extracting'` for the reconciler (today only
  `status` is indexed).
- More workers — claims and fencing already make that safe — with a shared LLM rate limit,
  backoff on 429s, prompt caching, and the Batch API for bulk re-extraction.
- Review queues and assignment instead of one list; ETags or SSE instead of many pollers.
- Retention for raw LLM responses.

## Known limitations

- **Wrong-field attribution**: a correctly quoted number attached to the wrong field (2-bedroom
  rent as 1-bedroom) passes the mechanical checks; the prompt and the reviewer are the defence.
- **Reviewed gaps don't carry over**, whether filled in or confirmed not in the document: there's
  no verified passage to compare, and the model missing a field twice doesn't prove it's still
  absent. They come back for review on the next version, with the earlier decision shown beside
  them.
- **Strict number and date reading**: `1,200` and `1.200` both read as 1200; Indian grouping and
  numeric dates like `03/01/2025` (day/month ambiguous) become gaps for the reviewer.
- **Only the newest version is reviewable**, once it's extracted. If it fails (e.g. a corrupt
  upload), older versions stay read-only until a retry succeeds or a new version is uploaded.
  Nothing is lost, but review waits.
- **Every upload is a new version**, even with identical content. The UI prevents a double submit
  (the upload button is disabled while a request is in flight and the file is cleared after it),
  but an API client sending the same upload twice gets two versions, the first one `superseded`.
  No values are duplicated, and an identical version carries over every reviewed value the model
  reads the same way again.
