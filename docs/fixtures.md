# Fixture traps

What the provided fixtures will exercise. Read before writing prompts, evidence logic or tests.

- Parsed text (unpdf) is single-spaced, one line per PDF line, but has mid-phrase line breaks (`twenty-four (24)\nmonths`, `Harborview\nResidential LP`) → evidence match needs whitespace normalisation (and nothing looser than we can defend).
- `MERIDIAN OFFICE SUPPLIES LLC` is upper-case; an LLM may re-case it → must fail verbatim check, not pass silently.
- Invoice v2 changes `due_date` (2025-10-14 → 2025-11-13) and `total_amount` ($5,230.29 → $6,126.45); everything else in the field set is unchanged. It also repeats `2025-09-14` in a new paragraph, inserts lines, and changes non-field items (terms, line items, subtotal, tax).
- Lease: `lease_start` is "March 1, 2025" (quote ≠ normalised value); late charge $75 near rent; end date near start date.
- Market report: `median_household_income` is absent (expected gap); distractors 4.9% vs 4.2%, $2,540 (2BR) vs $1,985 (1BR), "toward 3%" vs 3.8%.
