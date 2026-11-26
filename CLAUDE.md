# CLAUDE.md — Document Review Pipeline (Lomi Labs take-home)

Lean index for every session. Detail lives in `docs/`; keep this file short.

## What this is

Take-home for a Senior Full Stack Engineer role at Lomi Labs. PDF in → LLM extracts fields with
verbatim evidence → human reviews each value → re-extraction on a new version carries over reviews
whose evidence didn't change.

- Deadline: **Saturday 2026-11-28 23:59 UTC**. Budget: 15–18 hours, buffer kept on top.
- Session logs are submitted with the code; reasoning in the conversation is part of the deliverable.

## Read before

| When                                         | Read                                                                   |
| -------------------------------------------- | ---------------------------------------------------------------------- |
| Any design or implementation change          | `docs/decisions.md` (agreed choices + open questions)                  |
| Touching packages, schema or extraction flow | `docs/architecture.md`                                                 |
| Writing prompts, evidence logic or tests     | `docs/fixtures.md`                                                     |
| Checking a requirement                       | `docs/assignment.md` (frozen brief; root `README.md` will be replaced) |
| Judging fit to the role                      | `docs/jd.md`                                                           |

Record a decision in `docs/decisions.md` when it's made, not after.

## Working principles

- We are peers. Challenge ideas and assumptions in both directions; don't rubber-stamp.
- Priorities: **correctness → simplicity → maintainability**. No overengineering.
- Decisions rest on actual requirements and stated trade-offs. Separate _requirement_ from _assumption_.
- Prioritise by impact: the behaviours the brief says it tests come first.
- Phases: understand → plan/prioritise → architecture → implement. Don't jump ahead.
- WSD standards (global CLAUDE.md) are guidance only here, not rules.
- Code changes via Edit/Write so they show as IDE diffs. Don't move/rename provided files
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

## Agreed scope

Smaller and reliable end to end beats broad with correctness compromises. Always keep something runnable (mock what isn't built yet).

- **P0 — invest most effort:** runnable `docker compose up` skeleton first; schema; durable extraction coordination; evidence validation; invoice v2 carry-over; concurrent-version policy; tests for these.
- **P1 — good enough:** the 5 endpoints + retry action; plain review UI; minimal Turborepo; prompt + raw response stored per extraction; README.
- **Out of scope (state in README):** deployment, auth, OCR, chunking, pagination/search, streaming, observability stack, CI workflow, Python worker, delete/edit documents.

## Conventions

- Conventional Commits with scope: `type(scope): message` (e.g. `chore(ai-integration): ...`). No Claude attribution in commits or PRs.
- Tests are written from requirements/behaviour, not implementation.

## Agents (`.claude/agents/`)

| Agent           | Use when                                                                       |
| --------------- | ------------------------------------------------------------------------------ |
| `code-reviewer` | After a meaningful change, before commit                                       |
| `test-agent`    | Writing tests for a requirement                                                |
| `evaluator`     | Milestones / before submission — requirements, correctness, scope vs the brief |

Give reviewers the code and the requirement, not our conclusions — an agent handed a hypothesis tends to confirm it.
