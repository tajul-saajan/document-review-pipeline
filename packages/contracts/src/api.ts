import type {
  DocumentType,
  FieldType,
  GapReason,
  ProgressCounts,
  ReviewAction,
  ReviewState,
  VersionStatus,
} from "@lomi/core";

export type ProgressCountsDto = ProgressCounts;

// Counts for the document's current version; all zero until that version is extracted.
export interface ProgressDto extends ProgressCountsDto {
  versionNo: number;
  status: VersionStatus;
}

export interface DocumentSummaryDto {
  id: string;
  type: DocumentType;
  title: string;
  currentVersion: number;
  status: VersionStatus;
  progress: ProgressCountsDto;
}

export interface ReviewDto {
  action: ReviewAction;
  correctedValue: string | null;
  correctedCurrency: string | null;
  note: string | null;
  createdAt: string;
  carriedOver: boolean;
}

export type ReviewRequestDto =
  | { action: "approve"; note?: string }
  | { action: "correct"; correctedValue: string; correctedCurrency?: string; note?: string };

export interface ReviewResultDto {
  valueId: string;
  reviewState: ReviewState;
  review: ReviewDto;
}

// The same field in the latest earlier extracted version, so a reviewer can see what changed.
export interface PreviousValueDto {
  versionNo: number;
  value: string | null;
  sourceText: string | null;
  currency: string | null;
  // Set when the field was a gap in that version, so "was not found" isn't shown as a bare null.
  gapReason: GapReason | null;
  review: ReviewDto | null;
}

export interface ValueDto {
  id: string;
  field: string;
  fieldType: FieldType;
  // Canonical value; sourceText is how the document prints it.
  value: string | null;
  sourceText: string | null;
  currency: string | null;
  evidence: string | null;
  // Offsets into DocumentDetailDto.version.text, for highlighting.
  evidenceStart: number | null;
  evidenceEnd: number | null;
  gapReason: GapReason | null;
  gapDetail: string | null;
  reviewState: ReviewState;
  review: ReviewDto | null;
  previous: PreviousValueDto | null;
}

export interface VersionSummaryDto {
  versionNo: number;
  status: VersionStatus;
  createdAt: string;
}

export interface DocumentDetailDto {
  id: string;
  type: DocumentType;
  title: string;
  currentVersion: number;
  // The version shown: the current one unless another was requested.
  version: {
    versionNo: number;
    status: VersionStatus;
    lastError: string | null;
    createdAt: string;
    text: string | null;
  };
  versions: VersionSummaryDto[];
  values: ValueDto[];
}
