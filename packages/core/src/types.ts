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
