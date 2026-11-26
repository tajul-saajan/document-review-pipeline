// HTTP response shapes produced by api and consumed by web.
import type { DocumentType, VersionStatus } from "@lomi/core";

export interface DocumentSummaryDto {
  id: string;
  type: DocumentType;
  title: string;
  currentVersion: number;
  status: VersionStatus;
}
