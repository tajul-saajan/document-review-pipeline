import type { PreviousValueDto, ReviewDto, ValueDto } from "@lomi/contracts";
import { type FieldType, type GapReason, reviewState } from "@lomi/core";
import type { ExtractedValue, Review } from "@lomi/db";

type ValueRow = ExtractedValue & { reviews: Review[] };

export function reviewDto(review: Review): ReviewDto {
  return {
    action: review.action,
    correctedValue: review.correctedValue,
    correctedCurrency: review.correctedCurrency,
    note: review.note,
    createdAt: review.createdAt.toISOString(),
    carriedOver: review.carriedFromReviewId !== null,
  };
}

export function toReviewDto(review: Review | undefined): ReviewDto | null {
  return review ? reviewDto(review) : null;
}

export function toPreviousDto(
  versionNo: number,
  row: ValueRow | undefined,
): PreviousValueDto | null {
  if (!row) return null;
  return {
    versionNo,
    value: row.value,
    sourceText: row.sourceText,
    currency: row.currency,
    gapReason: row.gapReason as GapReason | null,
    review: toReviewDto(row.reviews[0]),
  };
}

export function toValueDto(row: ValueRow, previous: PreviousValueDto | null): ValueDto {
  const [latest] = row.reviews;
  return {
    id: row.id,
    field: row.field,
    // Both columns are TEXT but only ever written from core's ExtractedValue, whose types these are.
    fieldType: row.fieldType as FieldType,
    value: row.value,
    sourceText: row.sourceText,
    currency: row.currency,
    evidence: row.evidence,
    evidenceStart: row.evidenceStart,
    evidenceEnd: row.evidenceEnd,
    gapReason: row.gapReason as GapReason | null,
    gapDetail: row.gapDetail,
    reviewState: reviewState(latest ?? null),
    review: toReviewDto(latest),
    previous,
  };
}
