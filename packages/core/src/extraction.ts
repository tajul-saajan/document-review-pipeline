import { z } from "zod";
import { isCurrencyEvidenced } from "./currency.js";
import { findEvidence } from "./evidence.js";
import { type DocumentType, FIELDS, FieldType } from "./fields.js";
import { canonicalFromSource, isValidValue } from "./values.js";

export const GapReason = {
  NotReturned: "not_returned",
  NotFound: "not_found",
  EvidenceNotInText: "evidence_not_in_text",
  InvalidFormat: "invalid_format",
  ValueNotInEvidence: "value_not_in_evidence",
  CurrencyNotInEvidence: "currency_not_in_evidence",
} as const;
export type GapReason = (typeof GapReason)[keyof typeof GapReason];

export interface ExtractedValue {
  field: string;
  fieldType: FieldType;
  // Canonical form (2350.00, 2025-03-01) for comparison; sourceText is the same value as the
  // document prints it ($2,350.00, March 1, 2025) for the reviewer.
  value: string | null;
  sourceText: string | null;
  currency: string | null;
  evidence: string | null;
  evidenceStart: number | null;
  evidenceEnd: number | null;
  gapReason: GapReason | null;
  gapDetail: string | null;
}

// The shape the LLM must return. Field names are restricted to the document type's fields so
// structured output can't invent new ones.
export function extractionOutputSchema(type: DocumentType) {
  const names = FIELDS[type].map(({ field }) => field) as [string, ...string[]];
  return z
    .object({
      fields: z.array(
        z
          .object({
            field: z.enum(names),
            value: z.string().nullable(),
            source_text: z.string().nullable(),
            currency: z.string().nullable(),
            evidence: z.string().nullable(),
            not_found_reason: z.string().nullable(),
          })
          .strict(),
      ),
    })
    .strict();
}

export type ExtractionOutput = z.infer<ReturnType<typeof extractionOutputSchema>>;
type Answer = ExtractionOutput["fields"][number];

// Turns raw LLM output into exactly one value-or-gap per expected field. Throws if the output
// doesn't have the agreed shape: that's a failed extraction, not a set of gaps.
// Nothing unverified survives. A value is kept only if its quote appears verbatim in this
// version's text, the value as printed appears inside that quote, the canonical value is exactly
// what that printed form says (same digits and decimal places), and, for money, the quote states
// the currency. Checking the quote alone isn't enough: a real but unrelated line could otherwise
// "support" an invented value.
export function toExtractedValues(
  type: DocumentType,
  documentText: string,
  rawOutput: unknown,
): ExtractedValue[] {
  const { fields } = extractionOutputSchema(type).parse(rawOutput);

  return FIELDS[type].map(({ field, type: fieldType }) => {
    // First answer wins if the LLM repeats a field; later duplicates are ignored.
    const answer = fields.find((f) => f.field === field);
    return verify(field, fieldType, documentText, answer);
  });
}

function verify(
  field: string,
  fieldType: FieldType,
  documentText: string,
  answer: Answer | undefined,
): ExtractedValue {
  const gap = (gapReason: GapReason, gapDetail: string): ExtractedValue => ({
    field,
    fieldType,
    value: null,
    sourceText: null,
    currency: null,
    evidence: null,
    evidenceStart: null,
    evidenceEnd: null,
    gapReason,
    gapDetail,
  });

  if (!answer) return gap(GapReason.NotReturned, "The extraction returned nothing for this field.");

  const { value, source_text, currency, evidence, not_found_reason } = answer;
  if (value === null || value.trim() === "") {
    return gap(GapReason.NotFound, not_found_reason?.trim() || "Not found in the document.");
  }

  const quote = evidence ? findEvidence(documentText, evidence) : null;
  if (!quote) {
    return gap(
      GapReason.EvidenceNotInText,
      evidence
        ? "The quoted evidence does not appear in the document text."
        : "No evidence was quoted for this value.",
    );
  }

  if (!isValidValue(fieldType, value)) {
    return gap(GapReason.InvalidFormat, `"${value}" is not a valid ${fieldType} value.`);
  }

  const printed = source_text ? findEvidence(quote.text, source_text) : null;
  if (!printed) {
    return gap(
      GapReason.ValueNotInEvidence,
      "The value as printed does not appear in its evidence.",
    );
  }

  const expected = canonicalFromSource(fieldType, printed.text);
  const actual = fieldType === FieldType.String ? value.replace(/\s+/g, " ").trim() : value;
  if (expected === null || expected !== actual) {
    return gap(
      GapReason.ValueNotInEvidence,
      `"${value}" does not match "${printed.text}" as printed in the document.`,
    );
  }

  let verifiedCurrency: string | null = null;
  if (fieldType === FieldType.Money) {
    if (!currency || !isCurrencyEvidenced(currency, quote.text)) {
      return gap(
        GapReason.CurrencyNotInEvidence,
        currency
          ? `The evidence does not state the currency ${currency}.`
          : "No currency was given for this amount.",
      );
    }
    verifiedCurrency = currency;
  }

  return {
    field,
    fieldType,
    value: actual,
    sourceText: printed.text,
    currency: verifiedCurrency,
    evidence: quote.text,
    evidenceStart: quote.start,
    evidenceEnd: quote.end,
    gapReason: null,
    gapDetail: null,
  };
}
