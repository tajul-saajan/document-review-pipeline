# Flows

Sequence diagrams for the main user and API flows. The guarantees behind them are in the
[README](../README.md); the reasoning is in [`decisions.md`](decisions.md).

Participants: **Web** (React UI, via nginx `/api`), **API** (Express), **PG** (Postgres, the
system of record), **Redis** (BullMQ, delivery only), **Worker**, **Claude**.

## 1. Upload a document

The upload returns as soon as Postgres has the PDF. The enqueue is a fast path, never waited on
beyond 2s and skipped entirely if Redis isn't connected; the reconciler (flow 5) covers it.

```mermaid
sequenceDiagram
    actor User
    participant Web
    participant API
    participant PG as Postgres
    participant Redis

    User->>Web: choose type + PDF, Upload
    Web->>API: POST /documents (multipart)
    API->>API: validate type, check %PDF- header
    API->>PG: insert document + version 1 (status queued, PDF)
    PG-->>API: committed
    API->>Redis: add job (jobId = versionId), max 2s
    Note over API,Redis: if Redis is down or slow: logged, skipped
    API-->>Web: 201 summary, status queued
    Web->>Web: open the document page
    loop every 2s while queued or extracting
        Web->>API: GET /documents/:id
        API->>PG: read version, values, reviews
        API-->>Web: status (+ values once extracted)
    end
```

## 2. Extraction (worker)

Every write after the claim checks the claim token, so a run that lost its lease (or whose version
was superseded) changes nothing.

```mermaid
sequenceDiagram
    participant Redis
    participant Worker
    participant PG as Postgres
    participant Claude

    Redis->>Worker: job { versionId }
    Worker->>PG: UPDATE … SET extracting, lease 30s, claim token, attempts + 1<br/>WHERE queued OR (lease expired AND attempts < 3)
    alt 0 rows (already taken, done or superseded)
        Worker->>Worker: skip
    else claimed
        loop every 10s until done
            Worker->>PG: renew lease (WHERE claim token matches)
        end
        Worker->>PG: read PDF + document type
        Worker->>Worker: parse PDF to text
        Worker->>Claude: prompt + JSON schema (value, quote, printed value, currency per field)
        Claude-->>Worker: structured output
        Worker->>Worker: core validates each field → value or gap with reason
        alt valid output
            Worker->>PG: one transaction (fenced by claim token):<br/>status extracted + parsed text, attempt row,<br/>values, carried-over reviews (flow 4)
        else LLM / parse / schema error
            Worker->>PG: one transaction (fenced): status failed + last error,<br/>attempt row with prompt and raw response
        end
    end
```

## 3. Review a value

Reviews are append-only: approve or correct adds a row, the extracted value never changes. The
`FOR SHARE` lock means a review and a new-version upload for the same document can't interleave.

```mermaid
sequenceDiagram
    actor Reviewer
    participant Web
    participant API
    participant PG as Postgres

    Reviewer->>Web: Approve, or Correct (value, currency, optional note)
    Web->>Web: check format with core (same rule as the API)
    Web->>API: POST /values/:id/review
    API->>API: validate body (422 if malformed), value format, currency
    API->>PG: BEGIN, lock document FOR SHARE
    API->>PG: value belongs to the current, extracted version?
    alt yes
        API->>PG: insert review (seq orders it), COMMIT
        API-->>Web: 201 with new review state
        Web->>API: refetch document + list (progress updates)
    else older or not-yet-extracted version
        API-->>Web: 409 VALUE_NOT_REVIEWABLE
    else unknown value
        API-->>Web: 404
    end
```

## 4. New version: supersede and carry-over

```mermaid
sequenceDiagram
    actor User
    participant Web
    participant API
    participant PG as Postgres
    participant Redis
    participant Worker

    User->>Web: Upload new version
    Web->>API: POST /documents/:id/versions
    API->>PG: BEGIN, lock document FOR UPDATE
    API->>PG: earlier queued/extracting versions → superseded,<br/>clear their claim token + lease
    Note over PG,Worker: a run still extracting an old version is now fenced out:<br/>its final write matches nothing and it stores nothing
    API->>PG: insert version n+1 (queued), COMMIT
    API->>Redis: add job (fast path)
    API-->>Web: 201, current version n+1
    Redis->>Worker: job
    Worker->>Worker: extract as in flow 2
    Worker->>PG: in the same transaction as the values:<br/>read latest earlier extracted version's values + latest reviews
    loop each field
        Worker->>Worker: carry the review only if neither side is a gap,<br/>the old quote still appears in the new text,<br/>and value + currency are equal
    end
    Worker->>PG: insert carried reviews (carried_from_review_id → source)
    Web->>API: GET /documents/:id (polling)
    API-->>Web: changed fields pending with "was …", the rest carried over
```

## 5. Recovery and retry

Redis can lose every job: the reconciler rebuilds the queue from Postgres. Retry is the only
manual path, and only for the current version when it failed.

```mermaid
sequenceDiagram
    actor User
    participant Web
    participant API
    participant PG as Postgres
    participant Redis
    participant Worker

    Note over Worker: worker killed mid-extraction, or Redis flushed
    loop worker start-up, then every 10s
        Worker->>PG: lease expired at 3 attempts → failed (worker_crashed_repeatedly) + attempt row
        Worker->>PG: find queued versions + expired leases under 3 attempts
        Worker->>Redis: re-add: queued as jobId = versionId, expired leases as<br/>versionId-attempt-n (a dead worker's job may still be active)
    end
    Redis->>Worker: job → claim and extract as in flow 2

    User->>Web: Retry extraction (failed version)
    Web->>API: POST /documents/:id/retry
    API->>PG: BEGIN, lock document FOR UPDATE
    alt current version is failed
        API->>PG: status queued, attempts 0, COMMIT
        API->>Redis: add job (fast path)
        API-->>Web: 202
    else anything else
        API-->>Web: 409 NOT_RETRYABLE
    end
```
