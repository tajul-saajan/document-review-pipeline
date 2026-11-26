// Queue contract shared by api (enqueues on upload/retry) and worker (consumes; reconciler re-enqueues).
// The job carries only an id: Postgres holds all state, so a lost job loses nothing.
export const EXTRACTION_QUEUE = "extraction";

export interface ExtractionJob {
  versionId: string;
}
