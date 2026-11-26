// Only an id, never state: Postgres is the source of truth, so a lost or duplicated job is harmless.
export const EXTRACTION_QUEUE = "extraction";

export interface ExtractionJob {
  versionId: string;
}
