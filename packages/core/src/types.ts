// Lifecycle of a document version. Mirrors the Postgres enum in packages/db;
// a compile-time check there keeps them equal.
export const VersionStatus = {
  Queued: "queued",
  Extracting: "extracting",
  Extracted: "extracted",
  Failed: "failed",
} as const;
export type VersionStatus = (typeof VersionStatus)[keyof typeof VersionStatus];
