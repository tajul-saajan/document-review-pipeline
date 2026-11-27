// Duplicates the Postgres enum so web can use it without importing Prisma;
// a compile-time check in packages/db keeps them equal.
export const VersionStatus = {
  Queued: "queued",
  Extracting: "extracting",
  Extracted: "extracted",
  Failed: "failed",
  // A newer version arrived before this one finished; it is never extracted or reviewed.
  Superseded: "superseded",
} as const;
export type VersionStatus = (typeof VersionStatus)[keyof typeof VersionStatus];

// Mirrors the Postgres enum like VersionStatus, kept equal by the same compile-time check.
export const ReviewAction = {
  Approve: "approve",
  Correct: "correct",
} as const;
export type ReviewAction = (typeof ReviewAction)[keyof typeof ReviewAction];

// Mutually exclusive, so progress counts add up to the number of values.
export const ReviewState = {
  Pending: "pending",
  Approved: "approved",
  Corrected: "corrected",
  CarriedOver: "carried_over",
} as const;
export type ReviewState = (typeof ReviewState)[keyof typeof ReviewState];

// Decided by the latest review only: reviews are append-only, so the newest one is the one in
// force. A review copied from the previous version counts as carried over, whatever its action.
export function reviewState(
  latest: { action: ReviewAction; carriedFromReviewId: string | null } | null,
): ReviewState {
  if (!latest) return ReviewState.Pending;
  if (latest.carriedFromReviewId) return ReviewState.CarriedOver;
  return latest.action === ReviewAction.Correct ? ReviewState.Corrected : ReviewState.Approved;
}
