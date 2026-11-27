import { z } from "zod";
import { type DocumentType, FIELDS, type FieldType } from "./fields.js";
import { findEvidence } from "./evidence.js";
import { isValidValue } from "./values.js";

export const GapReason = {
  NotReturned: "not_returned",
  NotFound: "not_found",
  EvidenceNotInText: "evidence_not_in_text",
  InvalidFormat: "invalid_format",
} as const;
export type GapReason = (typeof GapReason)[keyof typeof GapReason];

export interface ExtractedValue {
  field: string;
  fieldType: FieldType;
  value: string | null;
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
            evidence: z.string().nullable(),
            not_found_reason: z.string().nullable(),
          })
          .strict(),
      ),
    })
    .strict();
}

export type ExtractionOutput = z.infer<ReturnType<typeof extractionOutputSchema>>;

// Turns raw LLM output into exactly one value-or-gap per expected field. Throws if the output
// doesn't have the agreed shape: that's a failed extraction, not a set of gaps.
// Nothing unverified survives: a value is kept only if its quote appears verbatim in this
// version's text and it has the field type's canonical format.
export function toExtractedValues(
  type: DocumentType,
  documentText: string,
  rawOutput: unknown,
): ExtractedValue[] {
  const { fields } = extractionOutputSchema(type).parse(rawOutput);

  return FIELDS[type].map(({ field, type: fieldType }) => {
    const gap = (gapReason: GapReason, gapDetail: string): ExtractedValue => ({
      field,
      fieldType,
      value: null,
      evidence: null,
      evidenceStart: null,
      evidenceEnd: null,
      gapReason,
      gapDetail,
    });

    // First answer wins if the LLM repeats a field; later duplicates are ignored.
    const answer = fields.find((f) => f.field === field);
    if (!answer)
      return gap(GapReason.NotReturned, "The extraction returned nothing for this field.");

    const { value, evidence, not_found_reason } = answer;
    if (value === null || value.trim() === "") {
      return gap(GapReason.NotFound, not_found_reason?.trim() || "Not found in the document.");
    }

    const match = evidence ? findEvidence(documentText, evidence) : null;
    if (!match) {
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

    return {
      field,
      fieldType,
      value,
      evidence: match.text,
      evidenceStart: match.start,
      evidenceEnd: match.end,
      gapReason: null,
      gapDetail: null,
    };
  });
}
