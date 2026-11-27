import { describe, expect, it } from "vitest";
import { countProgress } from "../src/progress.js";
import { ReviewState } from "../src/types.js";

// Brief: GET /documents/:id/progress — "counts of pending / approved / corrected / carried-over
// values". Decided (docs/decisions.md "Progress categories"): the categories are mutually
// exclusive, so the counts add up to the number of values.

describe("countProgress", () => {
  it("is all zero for no values", () => {
    expect(countProgress([])).toStrictEqual({
      pending: 0,
      approved: 0,
      corrected: 0,
      carriedOver: 0,
      total: 0,
    });
  });

  it.each([
    [ReviewState.Pending, "pending"],
    [ReviewState.Approved, "approved"],
    [ReviewState.Corrected, "corrected"],
    [ReviewState.CarriedOver, "carriedOver"],
  ] as const)("counts a %s value in %s only", (state, bucket) => {
    expect(countProgress([state])).toStrictEqual({
      pending: 0,
      approved: 0,
      corrected: 0,
      carriedOver: 0,
      [bucket]: 1,
      total: 1,
    });
  });

  it("counts a mix of states per bucket", () => {
    const states = [
      ReviewState.CarriedOver,
      ReviewState.Pending,
      ReviewState.Approved,
      ReviewState.CarriedOver,
      ReviewState.Pending,
      ReviewState.Corrected,
      ReviewState.Pending,
    ];

    expect(countProgress(states)).toStrictEqual({
      pending: 3,
      approved: 1,
      corrected: 1,
      carriedOver: 2,
      total: 7,
    });
  });

  it("has buckets that always sum to the total", () => {
    const all = Object.values(ReviewState);
    // Every state sequence of length 0..4 drawn from the four states.
    const sequences: ReviewState[][] = [[]];
    for (let length = 1; length <= 4; length++) {
      for (const prefix of sequences.filter((s) => s.length === length - 1)) {
        for (const state of all) sequences.push([...prefix, state]);
      }
    }

    for (const states of sequences) {
      const { pending, approved, corrected, carriedOver, total } = countProgress(states);
      expect(pending + approved + corrected + carriedOver).toBe(total);
      expect(total).toBe(states.length);
    }
  });
});
