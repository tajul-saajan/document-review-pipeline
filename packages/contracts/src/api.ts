import type { DocumentType, VersionStatus } from "@lomi/core";

export interface DocumentSummaryDto {
  id: string;
  type: DocumentType;
  title: string;
  currentVersion: number;
  status: VersionStatus;
}
