// Duplicates the Postgres enum so web can use it without importing Prisma;
// a compile-time check in packages/db keeps them equal.
export const VersionStatus = {
  Queued: "queued",
  Extracting: "extracting",
  Extracted: "extracted",
  Failed: "failed",
} as const;
export type VersionStatus = (typeof VersionStatus)[keyof typeof VersionStatus];
