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

## Known fixture traps

- Parsed text has padded columns and mid-phrase line breaks → evidence match needs whitespace normalisation (and nothing looser than we can defend).
- `MERIDIAN OFFICE SUPPLIES LLC` is upper-case; an LLM may re-case it → must fail verbatim check, not pass silently.
- Invoice v2 repeats `2025-09-14` in a new paragraph, inserts lines, and changes non-field items (terms, line items, subtotal, tax).
- Lease: `lease_start` is "March 1, 2025" (quote ≠ normalised value); late charge $75 near rent.
- Market report: `median_household_income` is absent (expected gap); distractors 4.9% vs 4.2%, $2,540 (2BR) vs $1,985 (1BR), "toward 3%" vs 3.8%.

## Decisions

Record each as: decision — why — date. Nothing decided yet beyond the stack the brief mandates.

| Decision | Choice | Why | Date |
|---|---|---|---|
| Stack (mandated) | TS/Node API, React UI, Postgres, Redis queue, Turborepo, docker compose | Brief | 2026-11-26 |

## Open decisions

- Correction model: replace vs annotate (leaning annotate — keeps provenance).
- "Evidence unchanged" definition for carry-over.
- New version during extraction: reject / queue / supersede.
- UI refresh: poll / stream / manual.
- Store parsed text per version vs re-parse.
- Progress categories: is carried-over exclusive of approved/corrected?
- Seed runs real extraction (needs API key) or not.
- Monorepo package boundaries.
- Retry endpoint shape.

## Conventions

- Conventional Commits (`feat:`, `fix:`, …). No Claude attribution in commits or PRs.
- Tests are written from requirements/behaviour, not implementation.

## Agents (`.claude/agents/`)

| Agent | Use when | Reads |
|---|---|---|
| `code-reviewer` | After a meaningful change, before commit | diff, this file |
| `test-agent` | Writing tests for a requirement | `docs/assignment.md`, this file, public interfaces |
| `evaluator` | Milestones / before submission — requirements, correctness, scope vs the brief | `docs/assignment.md`, repo |

Give reviewers the code and the requirement, not our conclusions — an agent handed a hypothesis tends to confirm it.
