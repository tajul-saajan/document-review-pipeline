// Only an id, never state: Postgres is the source of truth, so a lost or duplicated job is harmless.
export const EXTRACTION_QUEUE = "extraction";

export interface ExtractionJob {
  versionId: string;
}

// jobId = versionId makes BullMQ drop duplicate enqueues of a version that is already waiting.
// Finished jobs are removed so the id is free again after a manual retry.
export function extractionJobOptions(versionId: string) {
  return { jobId: versionId, removeOnComplete: true, removeOnFail: true } as const;
}
