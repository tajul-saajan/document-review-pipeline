import { FieldType } from "./fields.js";

// The LLM is asked for these canonical formats. A value in any other shape becomes a gap
// rather than being reformatted here: reformatting would be us guessing what was meant.
const PATTERNS: Record<Exclude<FieldType, "string" | "date">, RegExp> = {
  [FieldType.Money]: /^-?\d+(\.\d{1,2})?$/,
  [FieldType.Number]: /^-?\d+(\.\d+)?$/,
  [FieldType.Percent]: /^-?\d+(\.\d+)?$/,
};

export function isValidValue(type: FieldType, value: string): boolean {
  switch (type) {
    case FieldType.String:
      return value.trim().length > 0;
    case FieldType.Date:
      return isIsoDate(value);
    default:
      return PATTERNS[type].test(value);
  }
}

export const VALUE_FORMATS: Record<FieldType, string> = {
  [FieldType.String]: "text exactly as written in the document",
  [FieldType.Date]: "ISO date YYYY-MM-DD",
  [FieldType.Money]: "decimal number without currency symbol or thousands separators, e.g. 5230.29",
  [FieldType.Number]: "plain number, e.g. 24",
  [FieldType.Percent]: "number without the % sign, e.g. 4.2",
};

function isIsoDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const [, y, m, d] = match.map(Number) as [number, number, number, number];
  // Round-trip through Date rejects impossible dates like 2025-02-30.
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}
