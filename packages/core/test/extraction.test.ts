import { describe, expect, it } from "vitest";
import { DocumentType, FIELDS } from "../src/fields.js";
import { GapReason, toExtractedValues, type ExtractedValue } from "../src/extraction.js";
import { parsedText } from "./parsed-text.js";

const invoiceV1 = parsedText("invoice-001");
const invoiceV2 = parsedText("invoice-001.v2");
const lease = parsedText("lease-excerpt-001");
const report = parsedText("market-report-excerpt-001");

interface Answer {
  field: string;
  value: string | null;
  source_text: string | null;
  currency: string | null;
  evidence: string | null;
  not_found_reason: string | null;
}

// An LLM answer that claims a value: canonical value, the value as printed, the quoted line,
// and the currency (money only).
function answer(
  field: string,
  value: string | null,
  sourceText: string | null,
  evidence: string | null,
  currency: string | null = null,
): Answer {
  return { field, value, source_text: sourceText, currency, evidence, not_found_reason: null };
}

function notFound(field: string, reason: string | null): Answer {
  return {
    field,
    value: null,
    source_text: null,
    currency: null,
    evidence: null,
    not_found_reason: reason,
  };
}

function byField(values: ExtractedValue[], field: string): ExtractedValue {
  const found = values.find((v) => v.field === field);
  if (!found) throw new Error(`no result for ${field}`);
  return found;
}

const GAP_SHAPE = {
  value: null,
  sourceText: null,
  currency: null,
  evidence: null,
  evidenceStart: null,
  evidenceEnd: null,
};

const INVOICE_V1_ANSWERS: Answer[] = [
  answer("invoice_number", "INV-2025-0847", "INV-2025-0847", "Invoice Number: INV-2025-0847"),
  answer("issue_date", "2025-09-14", "2025-09-14", "Issue Date: 2025-09-14"),
  answer("due_date", "2025-10-14", "2025-10-14", "Due Date: 2025-10-14"),
  answer(
    "vendor_name",
    "MERIDIAN OFFICE SUPPLIES LLC",
    "MERIDIAN OFFICE SUPPLIES LLC",
    "MERIDIAN OFFICE SUPPLIES LLC",
  ),
  answer("total_amount", "5230.29", "$5,230.29", "Total Due: $5,230.29", "USD"),
];

const LEASE_ANSWERS: Answer[] = [
  answer("tenant_name", "Dana Okafor", "Dana Okafor", 'and Dana Okafor ("Tenant")'),
  answer("monthly_rent", "2350.00", "$2,350.00", "monthly rent of $2,350.00", "USD"),
  answer(
    "security_deposit",
    "3525.00",
    "$3,525.00",
    "the sum of $3,525.00 as a security deposit",
    "USD",
  ),
  answer("lease_start", "2025-03-01", "March 1, 2025", "commencing on March 1, 2025"),
  answer(
    "term_months",
    "24",
    "twenty-four (24)",
    "The initial term of this Lease shall be twenty-four (24) months",
  ),
];

const REPORT_ANSWERS: Answer[] = [
  answer("report_quarter", "Q3 2025", "Q3 2025", "Reporting Period: Q3 2025"),
  answer(
    "market_area",
    "Eastport-Harborview Submarket",
    "Eastport-Harborview Submarket",
    "Market Area: Eastport-Harborview Submarket",
  ),
  answer("vacancy_rate", "4.2", "4.2%", "The overall vacancy rate declined to 4.2%"),
  answer(
    "average_rent_1br",
    "1985",
    "$1,985",
    "Average asking rent for a one-bedroom unit reached $1,985 per month",
    "USD",
  ),
  answer("year_over_year_rent_growth", "3.8", "3.8%", "a year-over-year increase of 3.8%"),
  notFound("median_household_income", "The report does not state household income."),
];

function invoiceWith(override: Answer): { fields: Answer[] } {
  return { fields: INVOICE_V1_ANSWERS.map((a) => (a.field === override.field ? override : a)) };
}

function leaseWith(override: Answer): { fields: Answer[] } {
  return { fields: LEASE_ANSWERS.map((a) => (a.field === override.field ? override : a)) };
}

function reportWith(override: Answer): { fields: Answer[] } {
  return { fields: REPORT_ANSWERS.map((a) => (a.field === override.field ? override : a)) };
}

function expectEvidenceIsDocumentText(values: ExtractedValue[], text: string): void {
  for (const v of values.filter((v) => v.gapReason === null)) {
    expect(text.slice(v.evidenceStart!, v.evidenceEnd!)).toBe(v.evidence);
  }
}

describe("toExtractedValues: happy path per document type", () => {
  it("keeps all five invoice v1 fields with printed form, currency and evidence", () => {
    const values = toExtractedValues(DocumentType.Invoice, invoiceV1, {
      fields: INVOICE_V1_ANSWERS,
    });

    expect(values.map((v) => [v.field, v.value, v.sourceText, v.currency, v.evidence])).toEqual([
      ["invoice_number", "INV-2025-0847", "INV-2025-0847", null, "Invoice Number: INV-2025-0847"],
      ["issue_date", "2025-09-14", "2025-09-14", null, "Issue Date: 2025-09-14"],
      ["due_date", "2025-10-14", "2025-10-14", null, "Due Date: 2025-10-14"],
      [
        "vendor_name",
        "MERIDIAN OFFICE SUPPLIES LLC",
        "MERIDIAN OFFICE SUPPLIES LLC",
        null,
        "MERIDIAN OFFICE SUPPLIES LLC",
      ],
      ["total_amount", "5230.29", "$5,230.29", "USD", "Total Due: $5,230.29"],
    ]);
    for (const v of values) {
      expect(v.gapReason).toBeNull();
      expect(v.gapDetail).toBeNull();
    }
    expectEvidenceIsDocumentText(values, invoiceV1);
  });

  it('keeps all five lease fields, reading "March 1, 2025" as 2025-03-01 and "twenty-four (24)" as 24', () => {
    const values = toExtractedValues(DocumentType.Lease, lease, { fields: LEASE_ANSWERS });

    expect(values.map((v) => [v.field, v.value, v.sourceText, v.currency, v.gapReason])).toEqual([
      ["tenant_name", "Dana Okafor", "Dana Okafor", null, null],
      ["monthly_rent", "2350.00", "$2,350.00", "USD", null],
      ["security_deposit", "3525.00", "$3,525.00", "USD", null],
      ["lease_start", "2025-03-01", "March 1, 2025", null, null],
      ["term_months", "24", "twenty-four (24)", null, null],
    ]);
    expectEvidenceIsDocumentText(values, lease);
  });

  it('keeps the market report fields, reading "4.2%" as 4.2, with median household income as a not_found gap', () => {
    const values = toExtractedValues(DocumentType.MarketReport, report, {
      fields: REPORT_ANSWERS,
    });

    expect(values.map((v) => [v.field, v.value, v.sourceText, v.currency, v.gapReason])).toEqual([
      ["report_quarter", "Q3 2025", "Q3 2025", null, null],
      ["market_area", "Eastport-Harborview Submarket", "Eastport-Harborview Submarket", null, null],
      ["vacancy_rate", "4.2", "4.2%", null, null],
      ["average_rent_1br", "1985", "$1,985", "USD", null],
      ["year_over_year_rent_growth", "3.8", "3.8%", null, null],
      ["median_household_income", null, null, null, GapReason.NotFound],
    ]);
    expectEvidenceIsDocumentText(values, report);
  });

  it("returns the fieldType of each field", () => {
    const values = toExtractedValues(DocumentType.Invoice, invoiceV1, {
      fields: INVOICE_V1_ANSWERS,
    });

    expect(values.map((v) => v.fieldType)).toEqual(FIELDS[DocumentType.Invoice].map((f) => f.type));
  });
});

describe("toExtractedValues: stored text is the document's, not the LLM's", () => {
  it("stores the document's own text as evidence, not the LLM's quote", () => {
    const values = toExtractedValues(DocumentType.Lease, lease, {
      fields: [
        answer(
          "term_months",
          "24",
          "twenty-four (24)",
          "The initial term of this Lease shall be twenty-four   (24) months",
        ),
      ],
    });

    const term = byField(values, "term_months");
    expect(term.value).toBe("24");
    expect(term.evidence).toBe("The initial term of this Lease shall be twenty-four (24)\nmonths");
    expect(lease.slice(term.evidenceStart!, term.evidenceEnd!)).toBe(term.evidence);
  });

  it("stores the document's own printed form as sourceText, not the LLM's copy", () => {
    const values = toExtractedValues(DocumentType.Lease, lease, {
      fields: [
        answer(
          "term_months",
          "24",
          "(24)   months",
          "The initial term of this Lease shall be twenty-four (24) months",
        ),
      ],
    });

    expect(byField(values, "term_months")).toMatchObject({
      value: "24",
      sourceText: "(24)\nmonths",
      gapReason: null,
    });
  });

  it("stores a string value with whitespace collapsed", () => {
    const values = toExtractedValues(
      DocumentType.MarketReport,
      report,
      reportWith(
        answer(
          "market_area",
          "Eastport-Harborview   Submarket ",
          "Eastport-Harborview Submarket",
          "Market Area: Eastport-Harborview Submarket",
        ),
      ),
    );

    expect(byField(values, "market_area")).toMatchObject({
      value: "Eastport-Harborview Submarket",
      gapReason: null,
    });
  });

  it("returns no currency for non-money fields even when the LLM supplies one", () => {
    const values = toExtractedValues(
      DocumentType.Invoice,
      invoiceV1,
      invoiceWith(answer("due_date", "2025-10-14", "2025-10-14", "Due Date: 2025-10-14", "USD")),
    );

    expect(byField(values, "due_date")).toMatchObject({
      value: "2025-10-14",
      currency: null,
      gapReason: null,
    });
  });
});

describe("toExtractedValues: one result per expected field", () => {
  it.each(Object.values(DocumentType))(
    "returns every %s field once, in field order, for empty output",
    (type) => {
      const values = toExtractedValues(type, invoiceV1, { fields: [] });

      expect(values.map((v) => v.field)).toEqual(FIELDS[type].map((f) => f.field));
      for (const v of values) {
        expect(v).toMatchObject({ ...GAP_SHAPE, gapReason: GapReason.NotReturned });
        expect(v.gapDetail).toBeTruthy();
      }
    },
  );

  it("returns results in field order even when the LLM answers out of order", () => {
    const values = toExtractedValues(DocumentType.Invoice, invoiceV1, {
      fields: [...INVOICE_V1_ANSWERS].reverse(),
    });

    expect(values.map((v) => v.field)).toEqual(FIELDS[DocumentType.Invoice].map((f) => f.field));
    expect(values.every((v) => v.gapReason === null)).toBe(true);
  });

  it("makes a field the LLM did not return a not_returned gap and keeps the rest", () => {
    const values = toExtractedValues(DocumentType.Invoice, invoiceV1, {
      fields: INVOICE_V1_ANSWERS.filter((a) => a.field !== "due_date"),
    });

    expect(values).toHaveLength(5);
    expect(byField(values, "due_date")).toMatchObject({
      ...GAP_SHAPE,
      gapReason: GapReason.NotReturned,
    });
    expect(byField(values, "total_amount").value).toBe("5230.29");
  });

  it("uses the first answer when the LLM returns a field twice", () => {
    const values = toExtractedValues(DocumentType.Invoice, invoiceV1, {
      fields: [
        ...INVOICE_V1_ANSWERS,
        answer("due_date", "2025-11-13", "2025-11-13", "Due Date: 2025-11-13"),
      ],
    });

    expect(values).toHaveLength(5);
    expect(byField(values, "due_date").value).toBe("2025-10-14");
  });

  it("uses the first answer even when it is a gap and a later duplicate would be valid", () => {
    const values = toExtractedValues(DocumentType.Invoice, invoiceV1, {
      fields: [notFound("due_date", "No due date stated."), ...INVOICE_V1_ANSWERS],
    });

    expect(values).toHaveLength(5);
    expect(byField(values, "due_date")).toMatchObject({
      ...GAP_SHAPE,
      gapReason: GapReason.NotFound,
    });
  });
});

describe("toExtractedValues: not found", () => {
  it("records a median household income returned as null as a not_found gap with the LLM's reason", () => {
    const reason = "The report does not mention household income.";
    const values = toExtractedValues(DocumentType.MarketReport, report, {
      fields: [notFound("median_household_income", reason)],
    });

    expect(byField(values, "median_household_income")).toMatchObject({
      ...GAP_SHAPE,
      gapReason: GapReason.NotFound,
      gapDetail: reason,
    });
  });

  it.each([
    ["null", null],
    ["whitespace-only", "   "],
  ])("gives a not_found gap a default reason when the LLM's reason is %s", (_, reason) => {
    const values = toExtractedValues(DocumentType.MarketReport, report, {
      fields: [notFound("median_household_income", reason)],
    });

    const gap = byField(values, "median_household_income");
    expect(gap.gapReason).toBe(GapReason.NotFound);
    expect(gap.gapDetail?.trim()).toBeTruthy();
  });

  it("treats an empty or whitespace value as not found, even with real evidence and source", () => {
    const values = toExtractedValues(
      DocumentType.Invoice,
      invoiceV1,
      invoiceWith(answer("due_date", "  ", "2025-10-14", "Due Date: 2025-10-14")),
    );

    expect(byField(values, "due_date")).toMatchObject({
      ...GAP_SHAPE,
      gapReason: GapReason.NotFound,
    });
  });
});

describe("toExtractedValues: evidence must be verbatim in this version's text", () => {
  it("makes a re-cased vendor quote an evidence_not_in_text gap", () => {
    const values = toExtractedValues(
      DocumentType.Invoice,
      invoiceV1,
      invoiceWith(
        answer(
          "vendor_name",
          "Meridian Office Supplies LLC",
          "Meridian Office Supplies LLC",
          "Meridian Office Supplies LLC",
        ),
      ),
    );

    expect(byField(values, "vendor_name")).toMatchObject({
      ...GAP_SHAPE,
      gapReason: GapReason.EvidenceNotInText,
    });
    expect(byField(values, "vendor_name").gapDetail).toBeTruthy();
  });

  it("never keeps a fabricated median household income with an invented quote", () => {
    const values = toExtractedValues(DocumentType.MarketReport, report, {
      fields: [
        answer(
          "median_household_income",
          "87500",
          "$87,500",
          "Median household income in the submarket was $87,500.",
          "USD",
        ),
      ],
    });

    expect(byField(values, "median_household_income")).toMatchObject({
      ...GAP_SHAPE,
      gapReason: GapReason.EvidenceNotInText,
    });
  });

  it.each([
    ["null", null],
    ["empty", ""],
    ["whitespace-only", " \n "],
  ])("makes a value with %s evidence an evidence_not_in_text gap", (_, evidence) => {
    const values = toExtractedValues(
      DocumentType.Invoice,
      invoiceV1,
      invoiceWith(answer("due_date", "2025-10-14", "2025-10-14", evidence)),
    );

    expect(byField(values, "due_date")).toMatchObject({
      ...GAP_SHAPE,
      gapReason: GapReason.EvidenceNotInText,
    });
  });

  it("checks evidence against the version given: v1 quotes for due date and total are gaps on v2's text", () => {
    const values = toExtractedValues(DocumentType.Invoice, invoiceV2, {
      fields: INVOICE_V1_ANSWERS,
    });

    expect(values.map((v) => [v.field, v.gapReason])).toEqual([
      ["invoice_number", null],
      ["issue_date", null],
      ["due_date", GapReason.EvidenceNotInText],
      ["vendor_name", null],
      ["total_amount", GapReason.EvidenceNotInText],
    ]);
    expectEvidenceIsDocumentText(values, invoiceV2);
  });

  it("keeps v2's own due date and total on v2's text", () => {
    const values = toExtractedValues(DocumentType.Invoice, invoiceV2, {
      fields: [
        answer("due_date", "2025-11-13", "2025-11-13", "Due Date: 2025-11-13"),
        answer("total_amount", "6126.45", "$6,126.45", "Total Due: $6,126.45", "USD"),
      ],
    });

    expect(byField(values, "due_date")).toMatchObject({ value: "2025-11-13", gapReason: null });
    expect(byField(values, "total_amount")).toMatchObject({
      value: "6126.45",
      sourceText: "$6,126.45",
      currency: "USD",
      gapReason: null,
    });
  });
});

describe("toExtractedValues: canonical formats", () => {
  it.each([
    ["total_amount", "$5,230.29", "$5,230.29", "Total Due: $5,230.29", "USD"],
    ["due_date", "October 14, 2025", "2025-10-14", "Due Date: 2025-10-14", null],
    ["due_date", "2025-02-30", "2025-10-14", "Due Date: 2025-10-14", null],
  ])("makes invoice %s %j an invalid_format gap", (field, value, source, evidence, currency) => {
    const values = toExtractedValues(
      DocumentType.Invoice,
      invoiceV1,
      invoiceWith(answer(field, value, source, evidence, currency)),
    );

    expect(byField(values, field)).toMatchObject({
      ...GAP_SHAPE,
      gapReason: GapReason.InvalidFormat,
    });
  });

  it('makes lease_start returned as "March 1, 2025" an invalid_format gap', () => {
    const values = toExtractedValues(DocumentType.Lease, lease, {
      fields: [
        answer("lease_start", "March 1, 2025", "March 1, 2025", "commencing on March 1, 2025"),
      ],
    });

    expect(byField(values, "lease_start")).toMatchObject({
      ...GAP_SHAPE,
      gapReason: GapReason.InvalidFormat,
    });
  });

  it('makes a vacancy rate returned as "4.2%" an invalid_format gap', () => {
    const values = toExtractedValues(DocumentType.MarketReport, report, {
      fields: [answer("vacancy_rate", "4.2%", "4.2%", "The overall vacancy rate declined to 4.2%")],
    });

    expect(byField(values, "vacancy_rate")).toMatchObject({
      ...GAP_SHAPE,
      gapReason: GapReason.InvalidFormat,
    });
  });
});

describe("toExtractedValues: value must be what its evidence prints (value_not_in_evidence)", () => {
  // Regression: an LLM value that contradicts its own, perfectly real, quote.
  it('makes invoice due_date "2025-11-13" quoting "Due Date: 2025-10-14" a gap', () => {
    const values = toExtractedValues(
      DocumentType.Invoice,
      invoiceV1,
      invoiceWith(answer("due_date", "2025-11-13", "2025-10-14", "Due Date: 2025-10-14")),
    );

    expect(byField(values, "due_date")).toMatchObject({
      ...GAP_SHAPE,
      gapReason: GapReason.ValueNotInEvidence,
    });
    expect(byField(values, "due_date").gapDetail).toBeTruthy();
  });

  it("makes the same contradiction a gap when the LLM also misreports source_text", () => {
    const values = toExtractedValues(
      DocumentType.Invoice,
      invoiceV1,
      invoiceWith(answer("due_date", "2025-11-13", "2025-11-13", "Due Date: 2025-10-14")),
    );

    expect(byField(values, "due_date")).toMatchObject({
      ...GAP_SHAPE,
      gapReason: GapReason.ValueNotInEvidence,
    });
  });

  // Regression: precision must match the document.
  it('makes security_deposit "3525" a gap when the lease prints "$3,525.00"', () => {
    const values = toExtractedValues(
      DocumentType.Lease,
      lease,
      leaseWith(
        answer(
          "security_deposit",
          "3525",
          "$3,525.00",
          "the sum of $3,525.00 as a security deposit",
          "USD",
        ),
      ),
    );

    expect(byField(values, "security_deposit")).toMatchObject({
      ...GAP_SHAPE,
      gapReason: GapReason.ValueNotInEvidence,
    });
  });

  it.each([
    ["rounded", "5230.3"],
    ["padded with an extra decimal", "5230.290"],
    ["truncated to an integer", "5230"],
  ])("makes a total_amount %s from $5,230.29 a gap", (_, value) => {
    const values = toExtractedValues(
      DocumentType.Invoice,
      invoiceV1,
      invoiceWith(answer("total_amount", value, "$5,230.29", "Total Due: $5,230.29", "USD")),
    );

    expect(byField(values, "total_amount").gapReason).toBe(GapReason.ValueNotInEvidence);
  });

  it('makes average_rent_1br padded to "1985.00" a gap when the report prints "$1,985"', () => {
    const values = toExtractedValues(
      DocumentType.MarketReport,
      report,
      reportWith(
        answer(
          "average_rent_1br",
          "1985.00",
          "$1,985",
          "Average asking rent for a one-bedroom unit reached $1,985 per month",
          "USD",
        ),
      ),
    );

    expect(byField(values, "average_rent_1br").gapReason).toBe(GapReason.ValueNotInEvidence);
  });

  it('makes vacancy_rate "4.20" a gap when the report prints "4.2%"', () => {
    const values = toExtractedValues(
      DocumentType.MarketReport,
      report,
      reportWith(
        answer("vacancy_rate", "4.20", "4.2%", "The overall vacancy rate declined to 4.2%"),
      ),
    );

    expect(byField(values, "vacancy_rate").gapReason).toBe(GapReason.ValueNotInEvidence);
  });

  it("makes the prior-quarter vacancy 4.9% a gap when quoted with the 4.2% sentence", () => {
    const values = toExtractedValues(
      DocumentType.MarketReport,
      report,
      reportWith(
        answer("vacancy_rate", "4.9", "4.9%", "The overall vacancy rate declined to 4.2%"),
      ),
    );

    expect(byField(values, "vacancy_rate").gapReason).toBe(GapReason.ValueNotInEvidence);
  });

  it("makes the 2BR rent $2,540 a gap when quoted with the 1BR rent line", () => {
    const values = toExtractedValues(
      DocumentType.MarketReport,
      report,
      reportWith(
        answer(
          "average_rent_1br",
          "2540",
          "$2,540",
          "Average asking rent for a one-bedroom unit reached $1,985 per month",
          "USD",
        ),
      ),
    );

    expect(byField(values, "average_rent_1br").gapReason).toBe(GapReason.ValueNotInEvidence);
  });

  it("makes monthly_rent the $75.00 late charge a gap when quoted with the rent sentence", () => {
    const values = toExtractedValues(
      DocumentType.Lease,
      lease,
      leaseWith(answer("monthly_rent", "75.00", "$75.00", "monthly rent of $2,350.00", "USD")),
    );

    expect(byField(values, "monthly_rent").gapReason).toBe(GapReason.ValueNotInEvidence);
  });

  it("makes a total whose source_text is elsewhere in the document, not in the quote, a gap", () => {
    const values = toExtractedValues(
      DocumentType.Invoice,
      invoiceV1,
      invoiceWith(answer("total_amount", "4815.00", "$4,815.00", "Total Due: $5,230.29", "USD")),
    );

    expect(byField(values, "total_amount").gapReason).toBe(GapReason.ValueNotInEvidence);
  });

  it.each([
    ["null", null],
    ["empty", ""],
  ])("makes a value with %s source_text a gap", (_, source) => {
    const values = toExtractedValues(
      DocumentType.Invoice,
      invoiceV1,
      invoiceWith(answer("due_date", "2025-10-14", source, "Due Date: 2025-10-14")),
    );

    expect(byField(values, "due_date")).toMatchObject({
      ...GAP_SHAPE,
      gapReason: GapReason.ValueNotInEvidence,
    });
  });

  it("makes a re-cased vendor value a gap even when evidence and source_text are verbatim", () => {
    const values = toExtractedValues(
      DocumentType.Invoice,
      invoiceV1,
      invoiceWith(
        answer(
          "vendor_name",
          "Meridian Office Supplies LLC",
          "MERIDIAN OFFICE SUPPLIES LLC",
          "MERIDIAN OFFICE SUPPLIES LLC",
        ),
      ),
    );

    expect(byField(values, "vendor_name").gapReason).toBe(GapReason.ValueNotInEvidence);
  });

  it("makes a partial tenant name a gap when the printed name is longer", () => {
    const values = toExtractedValues(
      DocumentType.Lease,
      lease,
      leaseWith(answer("tenant_name", "Dana", "Dana Okafor", 'and Dana Okafor ("Tenant")')),
    );

    expect(byField(values, "tenant_name").gapReason).toBe(GapReason.ValueNotInEvidence);
  });

  it("makes a term whose source_text is only the words twenty-four a gap", () => {
    const values = toExtractedValues(
      DocumentType.Lease,
      lease,
      leaseWith(
        answer(
          "term_months",
          "24",
          "twenty-four",
          "The initial term of this Lease shall be twenty-four (24) months",
        ),
      ),
    );

    expect(byField(values, "term_months").gapReason).toBe(GapReason.ValueNotInEvidence);
  });

  it("makes a lease_start whose source_text is the end date a gap", () => {
    const values = toExtractedValues(
      DocumentType.Lease,
      lease,
      leaseWith(
        answer(
          "lease_start",
          "2025-03-01",
          "February 28, 2027",
          "commencing on March 1, 2025 and ending on February 28, 2027",
        ),
      ),
    );

    expect(byField(values, "lease_start").gapReason).toBe(GapReason.ValueNotInEvidence);
  });

  // Documented limitation (agreed): a correctly printed number quoted from a real line but
  // assigned to the wrong field passes every mechanical check. Catching it is left to human
  // review, which sees the evidence line next to the value. This test records the current
  // behaviour so a change to it is deliberate; it is not a requirement.
  it("DOCUMENTED LIMITATION: a real figure attached to the wrong field is kept for human review", () => {
    const values = toExtractedValues(
      DocumentType.MarketReport,
      report,
      reportWith(
        answer(
          "median_household_income",
          "1985",
          "$1,985",
          "Average asking rent for a one-bedroom unit reached $1,985 per month",
          "USD",
        ),
      ),
    );

    expect(byField(values, "median_household_income")).toMatchObject({
      value: "1985",
      gapReason: null,
    });
  });
});

describe("toExtractedValues: money needs a currency the evidence supports", () => {
  it.each([
    ["no currency", null],
    ["a non-ISO currency", "US Dollar"],
    ["a lower-case code", "usd"],
    ["a currency the evidence does not show", "EUR"],
  ])("makes invoice total_amount with %s a currency_not_in_evidence gap", (_, currency) => {
    const values = toExtractedValues(
      DocumentType.Invoice,
      invoiceV1,
      invoiceWith(answer("total_amount", "5230.29", "$5,230.29", "Total Due: $5,230.29", currency)),
    );

    expect(byField(values, "total_amount")).toMatchObject({
      ...GAP_SHAPE,
      gapReason: GapReason.CurrencyNotInEvidence,
    });
    expect(byField(values, "total_amount").gapDetail).toBeTruthy();
  });

  it("makes USD a gap when the quote omits the $ even though the document has it nearby", () => {
    const values = toExtractedValues(
      DocumentType.Invoice,
      invoiceV1,
      invoiceWith(answer("total_amount", "5230.29", "5,230.29", "5,230.29", "USD")),
    );

    expect(byField(values, "total_amount").gapReason).toBe(GapReason.CurrencyNotInEvidence);
  });

  it.each([
    ["euro sign", "Gesamtbetrag: € 1.234,56", "€ 1.234,56"],
    ["ISO code", "Gesamtbetrag: EUR 1.234,56", "EUR 1.234,56"],
  ])("keeps a European-format EUR total stated with the %s", (_, line, printed) => {
    const text = `RECHNUNG\nRechnungsnummer: RE-2025-0042\n${line}\n`;
    const values = toExtractedValues(DocumentType.Invoice, text, {
      fields: [answer("total_amount", "1234.56", printed, line, "EUR")],
    });

    expect(byField(values, "total_amount")).toMatchObject({
      value: "1234.56",
      sourceText: printed,
      currency: "EUR",
      evidence: line,
      gapReason: null,
    });
  });

  it("makes a euro amount claimed as USD a currency gap", () => {
    const line = "Gesamtbetrag: € 1.234,56";
    const values = toExtractedValues(DocumentType.Invoice, `RECHNUNG\n${line}\n`, {
      fields: [answer("total_amount", "1234.56", "€ 1.234,56", line, "USD")],
    });

    expect(byField(values, "total_amount").gapReason).toBe(GapReason.CurrencyNotInEvidence);
  });

  it("keeps a GBP rent stated with the pound sign", () => {
    const line = "Tenant shall pay monthly rent of £1,850.00";
    const values = toExtractedValues(DocumentType.Lease, `TENANCY AGREEMENT\n${line}\n`, {
      fields: [answer("monthly_rent", "1850.00", "£1,850.00", line, "GBP")],
    });

    expect(byField(values, "monthly_rent")).toMatchObject({
      value: "1850.00",
      currency: "GBP",
      gapReason: null,
    });
  });

  it('makes "R$ 100,00" claimed as USD a currency gap, and keeps it as BRL', () => {
    const line = "Valor total: R$ 100,00";
    const text = `FATURA\n${line}\n`;
    const asUsd = toExtractedValues(DocumentType.Invoice, text, {
      fields: [answer("total_amount", "100.00", "R$ 100,00", line, "USD")],
    });
    const asBrl = toExtractedValues(DocumentType.Invoice, text, {
      fields: [answer("total_amount", "100.00", "R$ 100,00", line, "BRL")],
    });

    expect(byField(asUsd, "total_amount").gapReason).toBe(GapReason.CurrencyNotInEvidence);
    expect(byField(asBrl, "total_amount")).toMatchObject({
      value: "100.00",
      currency: "BRL",
      gapReason: null,
    });
  });
});

describe("toExtractedValues: check order", () => {
  it.each([
    [
      "missing evidence wins over a bad format, missing source and missing currency",
      answer("total_amount", "$5,230.29", null, "Total: $9,999.99", null),
      GapReason.EvidenceNotInText,
    ],
    [
      "a bad format wins over a missing source and missing currency",
      answer("total_amount", "$5,230.29", null, "Total Due: $5,230.29", null),
      GapReason.InvalidFormat,
    ],
    [
      "a value mismatch wins over a missing currency",
      answer("total_amount", "5230", "$5,230.29", "Total Due: $5,230.29", null),
      GapReason.ValueNotInEvidence,
    ],
  ])("%s", (_, a, reason) => {
    const values = toExtractedValues(DocumentType.Invoice, invoiceV1, invoiceWith(a));

    expect(byField(values, "total_amount").gapReason).toBe(reason);
  });
});

describe("toExtractedValues: malformed output is a failed extraction", () => {
  const valid = INVOICE_V1_ANSWERS[0]!;
  const without = (key: keyof Answer) =>
    Object.fromEntries(Object.entries(valid).filter(([k]) => k !== key));
  const withoutSource = without("source_text");
  const withoutCurrency = without("currency");
  const withoutReason = without("not_found_reason");

  it.each([
    ["null", null],
    ["undefined", undefined],
    ["a string", "INV-2025-0847"],
    ["an array", [valid]],
    ["an object without fields", {}],
    ["fields that is not an array", { fields: valid }],
    ["an unknown field name", { fields: [{ ...valid, field: "po_number" }] }],
    ["a field of another document type", { fields: [{ ...valid, field: "tenant_name" }] }],
    ["a numeric value", { fields: [{ ...valid, field: "total_amount", value: 5230.29 }] }],
    ["a numeric evidence", { fields: [{ ...valid, evidence: 847 }] }],
    ["a numeric source_text", { fields: [{ ...valid, source_text: 847 }] }],
    ["a non-string currency", { fields: [{ ...valid, currency: 840 }] }],
    ["an extra property on a field", { fields: [{ ...valid, confidence: 0.9 }] }],
    ["an extra top-level property", { fields: [valid], notes: "ok" }],
    ["a field missing source_text", { fields: [withoutSource] }],
    ["a field missing currency", { fields: [withoutCurrency] }],
    ["a field missing not_found_reason", { fields: [withoutReason] }],
    ["a field entry that is not an object", { fields: ["invoice_number"] }],
  ])("throws for %s", (_, raw) => {
    expect(() => toExtractedValues(DocumentType.Invoice, invoiceV1, raw)).toThrow();
  });
});
