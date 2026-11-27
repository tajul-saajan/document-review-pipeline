import { containsEvidence } from "./evidence.js";
import type { ExtractedValue } from "./extraction.js";
import type { ReviewAction } from "./types.js";

export interface CarriableReview {
  id: string;
  action: ReviewAction;
  correctedValue: string | null;
  correctedCurrency: string | null;
  note: string | null;
}

// The same field in the latest earlier extracted version, with its latest review.
export interface PreviousValue {
  value: string | null;
  currency: string | null;
  evidence: string | null;
  review: CarriableReview | null;
}

// Decides whether a reviewer's decision on the previous version still holds for the new one.
// It carries only when the passage the previous value was verified against is still in the new
// document word for word AND the new extraction reads the same value from it. Checking the old
// quote against the new text (not comparing positions or the new quote) keeps this robust to
// the document shifting around it and to the LLM quoting a slightly different span this time.
// Gaps never carry, including a gap the reviewer confirmed absent: there is no verified passage to
// compare, and the model missing a field twice doesn't show it's still absent. Errs towards
// pending: a needless re-review costs a click, a wrongly carried review is a silent error.
export function decideCarryOver(
  previous: PreviousValue | undefined,
  next: ExtractedValue,
  nextText: string,
): CarriableReview | null {
  if (!previous?.review) return null;
  if (previous.value === null || previous.evidence === null || next.value === null) return null;
  if (next.value !== previous.value || next.currency !== previous.currency) return null;
  if (!containsEvidence(nextText, previous.evidence)) return null;
  return previous.review;
}
