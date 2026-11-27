// Markers that can show which currency an amount is in. "$" alone is shared by many currencies;
// prefixed forms (US$, C$, R$, ...) are listed separately and a bare "$" only counts when it
// isn't part of one, so "R$ 100" can't be accepted as USD.
const MARKERS: { pattern: RegExp; codes: string[] }[] = [
  { pattern: /US\$/, codes: ["USD"] },
  { pattern: /(?:CA|C)\$/, codes: ["CAD"] },
  { pattern: /(?:AU|A)\$/, codes: ["AUD"] },
  { pattern: /NZ\$/, codes: ["NZD"] },
  { pattern: /S\$/, codes: ["SGD"] },
  { pattern: /HK\$/, codes: ["HKD"] },
  { pattern: /MX\$/, codes: ["MXN"] },
  { pattern: /R\$/, codes: ["BRL"] },
  {
    pattern: /(?<![A-Za-z])\$/,
    codes: ["USD", "CAD", "AUD", "NZD", "SGD", "HKD", "MXN"],
  },
  { pattern: /€/, codes: ["EUR"] },
  { pattern: /£/, codes: ["GBP"] },
  { pattern: /¥|￥/, codes: ["JPY", "CNY"] },
  { pattern: /₹/, codes: ["INR"] },
  { pattern: /₩/, codes: ["KRW"] },
  { pattern: /₺/, codes: ["TRY"] },
  { pattern: /₽/, codes: ["RUB"] },
  { pattern: /zł/, codes: ["PLN"] },
];

const ISO_CODE = /^[A-Z]{3}$/;

// The currency must be stated by the document, not assumed: either its ISO code appears in the
// evidence, or a symbol that is consistent with it does. An ambiguous "$" is accepted for any
// dollar currency; the reviewer sees the code and can correct it.
export function isCurrencyEvidenced(currency: string, evidence: string): boolean {
  if (!ISO_CODE.test(currency)) return false;
  if (new RegExp(`(?<![A-Za-z])${currency}(?![A-Za-z])`).test(evidence)) return true;
  return MARKERS.some(({ pattern, codes }) => codes.includes(currency) && pattern.test(evidence));
}
