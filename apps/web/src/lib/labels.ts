import type { PreviousValueDto, ValueDto } from "@lomi/contracts";
import {
  DocumentType,
  GapReason,
  ReviewState,
  VersionStatus,
  type DocumentType as DocumentTypeT,
  type GapReason as GapReasonT,
  type ReviewState as ReviewStateT,
  type VersionStatus as VersionStatusT,
} from "@lomi/core";

export const DOCUMENT_TYPE_LABELS: Record<DocumentTypeT, string> = {
  [DocumentType.Invoice]: "Invoice",
  [DocumentType.Lease]: "Lease",
  [DocumentType.MarketReport]: "Market report",
};

export const STATUS_LABELS: Record<VersionStatusT, string> = {
  [VersionStatus.Queued]: "Queued",
  [VersionStatus.Extracting]: "Extracting",
  [VersionStatus.Extracted]: "Extracted",
  [VersionStatus.Failed]: "Failed",
  [VersionStatus.Superseded]: "Superseded",
};

export const STATE_LABELS: Record<ReviewStateT, string> = {
  [ReviewState.Pending]: "Needs review",
  [ReviewState.Approved]: "Approved",
  [ReviewState.Corrected]: "Corrected",
  [ReviewState.CarriedOver]: "Carried over",
};

export const GAP_LABELS: Record<GapReasonT, string> = {
  [GapReason.NotReturned]: "Not returned by the model",
  [GapReason.NotFound]: "Not found in the document",
  [GapReason.EvidenceNotInText]: "Quote not found in the document text",
  [GapReason.InvalidFormat]: "Value in an invalid format",
  [GapReason.ValueNotInEvidence]: "Value doesn't match its quote",
  [GapReason.CurrencyNotInEvidence]: "Currency not shown in the quote",
};

// Failure reasons come from several places (the API, Prisma, our own messages); most already end
// in a full stop. Adds one only when it's missing, so a banner never reads "supported..".
export function asSentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

// The work is still running, so the page should keep refreshing.
export function isInFlight(status: VersionStatusT): boolean {
  return status === VersionStatus.Queued || status === VersionStatus.Extracting;
}

export function fieldLabel(field: string): string {
  const words = field.replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

// What the reviewer should compare against: the value as the previous version printed it.
export function displayValue(v: Pick<ValueDto, "value" | "sourceText" | "currency">): string {
  if (v.value === null) return "—";
  return v.sourceText ?? (v.currency ? `${v.value} ${v.currency}` : v.value);
}

// A gap the reviewer approved: they confirmed the field really isn't in the document (the
// annotation model's meaning of approving a gap, see docs/decisions.md).
export function isConfirmedMissing(
  v: Pick<ValueDto, "value"> & { review: { action: string } | null },
): boolean {
  return v.value === null && v.review?.action === "approve";
}

// A value changed when its reading differs from the previous version's, including moving into
// or out of a gap. Compares canonical value + currency, not the printed form, so a reformatted
// but equal amount isn't flagged.
export function hasChanged(
  current: Pick<ValueDto, "value" | "currency">,
  previous: PreviousValueDto | null,
): boolean {
  if (!previous) return false;
  return current.value !== previous.value || current.currency !== previous.currency;
}
