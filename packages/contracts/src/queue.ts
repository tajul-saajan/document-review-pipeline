// Only an id, never state: Postgres is the source of truth, so a lost or duplicated job is harmless.
export const EXTRACTION_QUEUE = "extraction";

export interface ExtractionJob {
  versionId: string;
}

// jobId = versionId makes BullMQ drop duplicate enqueues of a version that is already waiting.
// Finished jobs are removed so the id is free again after a manual retry.
//
// A reclaim (the version's lease expired) passes the attempt count into the id. A killed worker's
// job stays `active` in Redis until BullMQ's stalled check releases it (up to ~60s with the
// defaults), and re-adding the same id would be silently dropped until then. With its own id the
// reclaim is delivered at once, so recovery takes lease + reconcile interval; the leftover job is
// harmless because the Postgres claim lets only one run through. Within one attempt the id is
// stable, so repeated reconciler passes still collapse into one job.
export function extractionJobOptions(versionId: string, reclaimAttempt?: number) {
  const jobId = reclaimAttempt === undefined ? versionId : `${versionId}-attempt-${reclaimAttempt}`;
  return { jobId, removeOnComplete: true, removeOnFail: true } as const;
}
