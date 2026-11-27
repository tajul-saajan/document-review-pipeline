import { describe, expect, it } from "vitest";
import { type ReviewAction, ReviewState, reviewState } from "../src/types.js";

// Decided (docs/decisions.md "Progress categories"): pending / approved / corrected / carried over
// are mutually exclusive and decided by the latest review alone, so progress counts add up.

describe("reviewState", () => {
  it("is pending when the value has no review", () => {
    expect(reviewState(null)).toBe(ReviewState.Pending);
  });

  it.each<[ReviewAction, string | null, ReviewState]>([
    ["approve", null, ReviewState.Approved],
    ["correct", null, ReviewState.Corrected],
    ["approve", "review-from-v1", ReviewState.CarriedOver],
    ["correct", "review-from-v1", ReviewState.CarriedOver],
  ])("latest review %s carried from %s is %s", (action, carriedFromReviewId, expected) => {
    expect(reviewState({ action, carriedFromReviewId })).toBe(expected);
  });
});
