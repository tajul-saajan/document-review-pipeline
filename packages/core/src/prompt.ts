import { type DocumentType, FIELDS } from "./fields.js";
import { VALUE_FORMATS } from "./values.js";

export interface ExtractionPrompt {
  system: string;
  user: string;
}

// Each rule exists because the result is checked mechanically afterwards: quotes must match
// the text verbatim, values must be in canonical formats, and a missing field must say so
// rather than be guessed. Asking for the full labelled line makes the quote specific enough
// that it can't match an unrelated spot (e.g. a date repeated elsewhere in the document).
const SYSTEM = `You extract field values from a business document for a human reviewer who checks every value against its source.

Rules:
- Use only the document text provided. Never infer, compute, or use outside knowledge.
- For each field, "evidence" must be copied verbatim from the document: the full line or sentence containing the value, including its label where there is one (e.g. "Due Date: 2025-10-14"). Keep the original capitalisation, punctuation and wording exactly.
- "value" must use the format given for the field's type.
- If the document does not state a field, set "value" and "evidence" to null and explain briefly in "not_found_reason". Do not guess, and do not substitute a related figure.
- Return every requested field exactly once.`;

export function buildExtractionPrompt(type: DocumentType, documentText: string): ExtractionPrompt {
  const fieldList = FIELDS[type]
    .map(({ field, type: fieldType }) => `- ${field} (${fieldType}): ${VALUE_FORMATS[fieldType]}`)
    .join("\n");

  const user = `Document type: ${type}

Fields to extract:
${fieldList}

<document>
${documentText}
</document>`;

  return { system: SYSTEM, user };
}
