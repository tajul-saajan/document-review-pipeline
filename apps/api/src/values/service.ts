import type { ReviewRequestDto, ReviewResultDto } from "@lomi/contracts";
import { FieldType, isValidValue, ReviewAction, reviewState } from "@lomi/core";
import { ZodError } from "zod";
import { reviewDto } from "../documents/mappers.js";
import { HttpError } from "../errors.js";
import type { NewReview, ValueRepository } from "./repository.js";

const ISO_CURRENCY = /^[A-Z]{3}$/;

export class ValueService {
  constructor(private readonly values: ValueRepository) {}

  // Corrections are annotations: the extracted value is never changed, the review records what
  // the reviewer says it should be. A correction must be in the same canonical form the
  // extraction produces, so corrected and extracted values compare like for like.
  async review(valueId: string, request: ReviewRequestDto): Promise<ReviewResultDto> {
    const value = await this.values.findFieldType(valueId);
    if (!value) throw new HttpError(404, "NOT_FOUND", "Value not found.");

    const result = await this.values.createReview(
      valueId,
      toNewReview(value.fieldType as FieldType, request),
    );
    if (result.outcome === "not_found") throw new HttpError(404, "NOT_FOUND", "Value not found.");
    if (result.outcome === "not_reviewable") {
      throw new HttpError(
        409,
        "VALUE_NOT_REVIEWABLE",
        "Only values of a document's current, extracted version can be reviewed.",
      );
    }

    return { valueId, reviewState: reviewState(result.review), review: reviewDto(result.review) };
  }
}

function toNewReview(fieldType: FieldType, request: ReviewRequestDto): NewReview {
  const note = request.note ?? null;
  if (request.action === "approve") {
    return { action: ReviewAction.Approve, correctedValue: null, correctedCurrency: null, note };
  }

  const { correctedValue, correctedCurrency } = request;
  if (!isValidValue(fieldType, correctedValue)) {
    throw invalid("correctedValue", `Not a valid ${fieldType} value in canonical form.`);
  }
  if (fieldType === FieldType.Money) {
    if (!correctedCurrency || !ISO_CURRENCY.test(correctedCurrency)) {
      throw invalid("correctedCurrency", "A money correction needs an ISO 4217 currency code.");
    }
  } else if (correctedCurrency !== undefined) {
    throw invalid("correctedCurrency", "Only money values have a currency.");
  }
  return {
    action: ReviewAction.Correct,
    correctedValue,
    correctedCurrency: correctedCurrency ?? null,
    note,
  };
}

// Raised as a ZodError so it reaches the client in the same 422 shape as request validation.
function invalid(field: string, message: string): ZodError {
  return new ZodError([{ code: "custom", path: [field], message, input: undefined }]);
}
