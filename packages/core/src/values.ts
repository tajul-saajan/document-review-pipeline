import { FieldType } from "./fields.js";

// The LLM is asked for these canonical formats. A value in any other shape becomes a gap
// rather than being reformatted here: reformatting would be us guessing what was meant.
// Decimal places are not fixed: they must match the document, which the source check enforces.
const DECIMAL = /^-?\d+(\.\d+)?$/;

export function isValidValue(type: FieldType, value: string): boolean {
  switch (type) {
    case FieldType.String:
      return value.trim().length > 0;
    case FieldType.Date:
      return isIsoDate(value);
    default:
      return DECIMAL.test(value);
  }
}

export const VALUE_FORMATS: Record<FieldType, string> = {
  [FieldType.String]: "text exactly as written in the document",
  [FieldType.Date]: "ISO date YYYY-MM-DD",
  [FieldType.Money]:
    "amount without currency symbol or thousands separators, with exactly the decimal places printed (e.g. $5,230.29 → 5230.29), plus the ISO 4217 currency code",
  [FieldType.Number]: "plain number with exactly the decimal places printed, e.g. 24",
  [FieldType.Percent]:
    "number without the % sign, with exactly the decimal places printed (e.g. 4.2% → 4.2)",
};

// Converts the value as printed in the document into the canonical form, so the LLM's value can
// be checked against what the document actually says. Returns null when the printed form can't
// be read unambiguously; the caller treats that as a mismatch (a gap), never as a pass.
export function canonicalFromSource(type: FieldType, source: string): string | null {
  const text = source.replace(/\s+/g, " ").trim();
  if (text.length === 0) return null;
  switch (type) {
    case FieldType.String:
      return text;
    case FieldType.Date:
      return parseDate(text);
    default:
      return parseNumber(text, type);
  }
}

// A minus counts only when not attached to a word (so "SD-400" isn't -400); a leading
// separator is allowed so ".5" reads as 0.5 rather than 5. \p{Zs} covers the plain, no-break
// and narrow no-break spaces used as thousands separators.
const NUMBER_TOKEN = /(?:(?<![\p{L}\p{N}])-)?[.,]?\d(?:[\d.,'\p{Zs}]*\d)?/gu;
const GROUPING = /[.,'\p{Zs}]/u;

// Exactly one number in the printed text; its digits and decimal places are kept as printed,
// so 2,350.00 → "2350.00" and a value of "2350" does not match it. Anything that can't be read
// unambiguously returns null, which the caller turns into a gap.
function parseNumber(text: string, type: FieldType): string | null {
  const tokens = text.match(NUMBER_TOKEN);
  if (!tokens || tokens.length !== 1) return null;

  const token = tokens[0]!;
  const negative = token.startsWith("-");
  const body = negative ? token.slice(1) : token;

  const decimalSep = decimalSeparator(body, type);
  const at = decimalSep ? body.lastIndexOf(decimalSep) : -1;
  const integerPart = at === -1 ? body : body.slice(0, at);
  const fraction = at === -1 ? "" : body.slice(at + 1);
  if (decimalSep && !/^\d+$/.test(fraction)) return null;

  // Grouping must be well formed (1-3 digits, then groups of exactly 3), otherwise two numbers
  // separated by a space ("24 36") or a malformed amount ("1,234,56") would merge into one.
  const groups = integerPart.split(GROUPING);
  if (
    groups.length > 1 &&
    (!/^\d{1,3}$/.test(groups[0]!) || groups.slice(1).some((g) => !/^\d{3}$/.test(g)))
  ) {
    return null;
  }
  const integer = groups.join("") || "0";
  if (!/^\d+$/.test(integer)) return null;

  return `${negative ? "-" : ""}${integer}${fraction ? `.${fraction}` : ""}`;
}

function decimalSeparator(body: string, type: FieldType): "," | "." | null {
  const lastComma = body.lastIndexOf(",");
  const lastDot = body.lastIndexOf(".");
  if (lastComma !== -1 && lastDot !== -1) return lastComma > lastDot ? "," : ".";
  if (lastComma === -1 && lastDot === -1) return null;

  const sep = lastComma !== -1 ? "," : ".";
  if (body.split(sep).length - 1 > 1) return null;

  const before = body.slice(0, body.lastIndexOf(sep)).replace(GROUPING, "");
  const after = body.length - body.lastIndexOf(sep) - 1;
  // A lone separator followed by exactly three digits is read as grouping (1,200 / 1.200 →
  // 1200): the documented ambiguity for money and plain numbers. It can't be grouping after a
  // leading 0 (0.075) or in a percentage (8.625%), so those always read as decimals.
  if (after === 3 && type !== FieldType.Percent && before !== "" && before !== "0") return null;
  return sep;
}

const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

function monthNumber(name: string): number | null {
  const key = name.toLowerCase().replace(/\.$/, "");
  const index = MONTHS.findIndex((m) => m === key || (key.length >= 3 && m.startsWith(key)));
  return index === -1 ? null : index + 1;
}

// Unambiguous forms only. Numeric forms like 03/01/2025 are rejected because day and month
// order can't be told apart; such a date becomes a gap for the reviewer to fill in.
function parseDate(text: string): string | null {
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (iso) return toIsoDate(+iso[1]!, +iso[2]!, +iso[3]!);

  const monthFirst = /^([A-Za-z]+\.?) (\d{1,2})(?:st|nd|rd|th)?,? (\d{4})$/.exec(text);
  if (monthFirst) {
    const month = monthNumber(monthFirst[1]!);
    return month ? toIsoDate(+monthFirst[3]!, month, +monthFirst[2]!) : null;
  }

  const dayFirst = /^(\d{1,2})(?:st|nd|rd|th)? ([A-Za-z]+\.?),? (\d{4})$/.exec(text);
  if (dayFirst) {
    const month = monthNumber(dayFirst[2]!);
    return month ? toIsoDate(+dayFirst[3]!, month, +dayFirst[1]!) : null;
  }

  return null;
}

function toIsoDate(year: number, month: number, day: number): string | null {
  const iso = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return isIsoDate(iso) ? iso : null;
}

function isIsoDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const [, y, m, d] = match.map(Number) as [number, number, number, number];
  // Round-trip through Date rejects impossible dates like 2025-02-30.
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}
