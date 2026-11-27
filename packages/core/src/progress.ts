import { ReviewState } from "./types.js";

export interface ProgressCounts {
  pending: number;
  approved: number;
  corrected: number;
  carriedOver: number;
  total: number;
}

// The only place review progress is counted, so the progress endpoint, the document list and the
// detail page's per-value states can't disagree. States are mutually exclusive: each value lands
// in exactly one bucket and the buckets sum to the total.
export function countProgress(states: readonly ReviewState[]): ProgressCounts {
  const counts: ProgressCounts = {
    pending: 0,
    approved: 0,
    corrected: 0,
    carriedOver: 0,
    total: 0,
  };
  for (const state of states) {
    counts.total += 1;
    if (state === ReviewState.Pending) counts.pending += 1;
    else if (state === ReviewState.Approved) counts.approved += 1;
    else if (state === ReviewState.Corrected) counts.corrected += 1;
    else counts.carriedOver += 1;
  }
  return counts;
}
