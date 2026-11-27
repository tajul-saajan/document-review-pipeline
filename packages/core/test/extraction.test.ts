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
  evidence: string | null;
  not_found_reason: string | null;
}

function answer(
  field: string,
  value: string | null,
  evidence: string | null,
  reason: string | null = null,
): Answer {
  return { field, value, evidence, not_found_reason: reason };
}

function byField(values: ExtractedValue[], field: string): ExtractedValue {
  const found = values.find((v) => v.field === field);
  if (!found) throw new Error(`no result for ${field}`);
  return found;
}

const INVOICE_V1_ANSWERS: Answer[] = [
  answer("invoice_number", "INV-2025-0847", "Invoice Number: INV-2025-0847"),
  answer("issue_date", "2025-09-14", "Issue Date: 2025-09-14"),
  answer("due_date", "2025-10-14", "Due Date: 2025-10-14"),
  answer("vendor_name", "MERIDIAN OFFICE SUPPLIES LLC", "MERIDIAN OFFICE SUPPLIES LLC"),
  answer("total_amount", "5230.29", "Total Due: $5,230.29"),
];

function invoiceWith(override: Answer): { fields: Answer[] } {
  return { fields: INVOICE_V1_ANSWERS.map((a) => (a.field === override.field ? override : a)) };
}

describe("toExtractedValues: kept values", () => {
  it("keeps all five invoice v1 fields when quotes are verbatim and values canonical", () => {
    const values = toExtractedValues(DocumentType.Invoice, invoiceV1, {
      fields: INVOICE_V1_ANSWERS,
    });

    expect(values.map((v) => [v.field, v.value, v.gapReason])).toEqual([
      ["invoice_number", "INV-2025-0847", null],
      ["issue_date", "2025-09-14", null],
      ["due_date", "2025-10-14", null],
      ["vendor_name", "MERIDIAN OFFICE SUPPLIES LLC", null],
      ["total_amount", "5230.29", null],
    ]);
    for (const v of values) {
      expect(v.evidence).not.toBeNull();
      expect(invoiceV1.slice(v.evidenceStart!, v.evidenceEnd!)).toBe(v.evidence);
      expect(v.gapDetail).toBeNull();
    }
  });

  it("stores the document's own text as evidence, not the LLM's quote", () => {
    const values = toExtractedValues(DocumentType.Lease, lease, {
      fields: [
        answer(
          "term_months",
          "24",
          "The initial term of this Lease shall be twenty-four   (24) months",
        ),
      ],
    });

    const term = byField(values, "term_months");
    expect(term.value).toBe("24");
    expect(term.evidence).toBe("The initial term of this Lease shall be twenty-four (24)\nmonths");
    expect(lease.slice(term.evidenceStart!, term.evidenceEnd!)).toBe(term.evidence);
  });

  it("keeps lease_start normalised to ISO when the quote has the written-out date", () => {
    const values = toExtractedValues(DocumentType.Lease, lease, {
      fields: [answer("lease_start", "2025-03-01", "commencing on March 1, 2025")],
    });

    expect(byField(values, "lease_start")).toMatchObject({
      value: "2025-03-01",
      evidence: "commencing on March 1, 2025",
      gapReason: null,
    });
  });

  it("returns the fieldType of each field", () => {
    const values = toExtractedValues(DocumentType.Invoice, invoiceV1, {
      fields: INVOICE_V1_ANSWERS,
    });

    expect(values.map((v) => v.fieldType)).toEqual(FIELDS[DocumentType.Invoice].map((f) => f.type));
  });
});

describe("toExtractedValues: one result per expected field", () => {
  it.each(Object.values(DocumentType))(
    "returns every %s field once, in field order, for empty output",
    (type) => {
      const values = toExtractedValues(type, invoiceV1, { fields: [] });

      expect(values.map((v) => v.field)).toEqual(FIELDS[type].map((f) => f.field));
      for (const v of values) {
        expect(v).toMatchObject({ value: null, evidence: null, gapReason: GapReason.NotReturned });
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
      value: null,
      gapReason: GapReason.NotReturned,
    });
    expect(byField(values, "total_amount").value).toBe("5230.29");
  });

  it("uses the first answer when the LLM returns a field twice", () => {
    const values = toExtractedValues(DocumentType.Invoice, invoiceV1, {
      fields: [...INVOICE_V1_ANSWERS, answer("due_date", "2025-11-13", "Due Date: 2025-10-14")],
    });

    expect(values).toHaveLength(5);
    expect(byField(values, "due_date").value).toBe("2025-10-14");
  });

  it("uses the first answer even when it is a gap and a later duplicate would be valid", () => {
    const values = toExtractedValues(DocumentType.Invoice, invoiceV1, {
      fields: [answer("due_date", null, null, "No due date stated."), ...INVOICE_V1_ANSWERS],
    });

    expect(values).toHaveLength(5);
    expect(byField(values, "due_date")).toMatchObject({
      value: null,
      gapReason: GapReason.NotFound,
    });
  });
});

describe("toExtractedValues: hallucination defence", () => {
  it("makes a re-cased vendor quote an evidence_not_in_text gap", () => {
    const values = toExtractedValues(
      DocumentType.Invoice,
      invoiceV1,
      invoiceWith(
        answer("vendor_name", "Meridian Office Supplies LLC", "Meridian Office Supplies LLC"),
      ),
    );

    expect(byField(values, "vendor_name")).toMatchObject({
      value: null,
      evidence: null,
      evidenceStart: null,
      evidenceEnd: null,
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
          "Median household income in the submarket was $87,500.",
        ),
      ],
    });

    expect(byField(values, "median_household_income")).toMatchObject({
      value: null,
      evidence: null,
      gapReason: GapReason.EvidenceNotInText,
    });
  });

  it("records a median household income returned as null as a not_found gap with the LLM's reason", () => {
    const reason = "The report does not mention household income.";
    const values = toExtractedValues(DocumentType.MarketReport, report, {
      fields: [answer("median_household_income", null, null, reason)],
    });

    expect(byField(values, "median_household_income")).toMatchObject({
      value: null,
      evidence: null,
      gapReason: GapReason.NotFound,
      gapDetail: reason,
    });
  });

  it("gives a not_found gap a default reason when the LLM supplies none", () => {
    const values = toExtractedValues(DocumentType.MarketReport, report, {
      fields: [answer("median_household_income", null, null, "   ")],
    });

    const gap = byField(values, "median_household_income");
    expect(gap.gapReason).toBe(GapReason.NotFound);
    expect(gap.gapDetail?.trim()).toBeTruthy();
  });

  it("treats an empty or whitespace value as not found, even with real evidence", () => {
    const values = toExtractedValues(
      DocumentType.Invoice,
      invoiceV1,
      invoiceWith(answer("due_date", "  ", "Due Date: 2025-10-14")),
    );

    expect(byField(values, "due_date")).toMatchObject({
      value: null,
      gapReason: GapReason.NotFound,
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
      invoiceWith(answer("due_date", "2025-10-14", evidence)),
    );

    expect(byField(values, "due_date")).toMatchObject({
      value: null,
      evidence: null,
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
    for (const v of values.filter((v) => v.gapReason === null)) {
      expect(invoiceV2.slice(v.evidenceStart!, v.evidenceEnd!)).toBe(v.evidence);
    }
  });

  it("keeps v2's own due date and total on v2's text", () => {
    const values = toExtractedValues(DocumentType.Invoice, invoiceV2, {
      fields: [
        answer("due_date", "2025-11-13", "Due Date: 2025-11-13"),
        answer("total_amount", "6126.45", "Total Due: $6,126.45"),
      ],
    });

    expect(byField(values, "due_date").value).toBe("2025-11-13");
    expect(byField(values, "total_amount").value).toBe("6126.45");
  });
});

describe("toExtractedValues: canonical formats", () => {
  it.each([
    ["total_amount", "$5,230.29", "Total Due: $5,230.29"],
    ["due_date", "October 14, 2025", "Due Date: 2025-10-14"],
    ["due_date", "2025-02-30", "Due Date: 2025-10-14"],
  ])("makes invoice %s %j an invalid_format gap", (field, value, evidence) => {
    const values = toExtractedValues(
      DocumentType.Invoice,
      invoiceV1,
      invoiceWith(answer(field, value, evidence)),
    );

    expect(byField(values, field)).toMatchObject({
      value: null,
      evidence: null,
      gapReason: GapReason.InvalidFormat,
    });
  });

  it('makes lease_start returned as "March 1, 2025" an invalid_format gap', () => {
    const values = toExtractedValues(DocumentType.Lease, lease, {
      fields: [answer("lease_start", "March 1, 2025", "commencing on March 1, 2025")],
    });

    expect(byField(values, "lease_start")).toMatchObject({
      value: null,
      gapReason: GapReason.InvalidFormat,
    });
  });

  it('makes a vacancy rate returned as "4.2%" an invalid_format gap', () => {
    const values = toExtractedValues(DocumentType.MarketReport, report, {
      fields: [answer("vacancy_rate", "4.2%", "The overall vacancy rate declined to 4.2%")],
    });

    expect(byField(values, "vacancy_rate")).toMatchObject({
      value: null,
      gapReason: GapReason.InvalidFormat,
    });
  });

  it('keeps a vacancy rate returned as "4.2"', () => {
    const values = toExtractedValues(DocumentType.MarketReport, report, {
      fields: [answer("vacancy_rate", "4.2", "The overall vacancy rate declined to 4.2%")],
    });

    expect(byField(values, "vacancy_rate")).toMatchObject({ value: "4.2", gapReason: null });
  });
});

describe("toExtractedValues: malformed output is a failed extraction", () => {
  const valid = INVOICE_V1_ANSWERS[0]!;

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
    ["an extra property on a field", { fields: [{ ...valid, confidence: 0.9 }] }],
    ["an extra top-level property", { fields: [valid], notes: "ok" }],
    [
      "a field missing not_found_reason",
      { fields: [{ field: "invoice_number", value: "x", evidence: "x" }] },
    ],
    ["a field entry that is not an object", { fields: ["invoice_number"] }],
  ])("throws for %s", (_, raw) => {
    expect(() => toExtractedValues(DocumentType.Invoice, invoiceV1, raw)).toThrow();
  });
});
