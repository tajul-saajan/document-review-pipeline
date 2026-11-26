// Kept as code rather than read from fixtures/expected-fields.json so the types are literal;
// test/fields.test.ts fails if the two drift apart.

export const DocumentType = {
  Invoice: "invoice",
  Lease: "lease",
  MarketReport: "market_report",
} as const;
export type DocumentType = (typeof DocumentType)[keyof typeof DocumentType];

export const FieldType = {
  String: "string",
  Date: "date",
  Money: "money",
  Number: "number",
  Percent: "percent",
} as const;
export type FieldType = (typeof FieldType)[keyof typeof FieldType];

export interface FieldSpec {
  field: string;
  type: FieldType;
}

export const FIELDS: Record<DocumentType, readonly FieldSpec[]> = {
  [DocumentType.Invoice]: [
    { field: "invoice_number", type: FieldType.String },
    { field: "issue_date", type: FieldType.Date },
    { field: "due_date", type: FieldType.Date },
    { field: "vendor_name", type: FieldType.String },
    { field: "total_amount", type: FieldType.Money },
  ],
  [DocumentType.Lease]: [
    { field: "tenant_name", type: FieldType.String },
    { field: "monthly_rent", type: FieldType.Money },
    { field: "security_deposit", type: FieldType.Money },
    { field: "lease_start", type: FieldType.Date },
    { field: "term_months", type: FieldType.Number },
  ],
  [DocumentType.MarketReport]: [
    { field: "report_quarter", type: FieldType.String },
    { field: "market_area", type: FieldType.String },
    { field: "vacancy_rate", type: FieldType.Percent },
    { field: "average_rent_1br", type: FieldType.Money },
    { field: "year_over_year_rent_growth", type: FieldType.Percent },
    { field: "median_household_income", type: FieldType.Money },
  ],
};

export function isDocumentType(value: string): value is DocumentType {
  return (Object.values(DocumentType) as string[]).includes(value);
}
