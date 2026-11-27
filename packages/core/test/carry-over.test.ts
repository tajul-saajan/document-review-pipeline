import { describe, expect, it } from "vitest";
import { type CarriableReview, decideCarryOver, type PreviousValue } from "../src/carry-over.js";
import { type ExtractedValue, toExtractedValues } from "../src/extraction.js";
import { parsedText } from "./parsed-text.js";

// Rule (docs/decisions.md, "Carry-over rule"): a review carries iff the previous value had a
// review, neither side is a gap, the previous evidence still appears (normalised) in the new
// version's text, and the new canonical value (and currency) equals the previous one.

const invoiceV1 = parsedText("invoice-001");
const invoiceV2 = parsedText("invoice-001.v2");

const approval: CarriableReview = {
  id: "11111111-1111-4111-8111-111111111111",
  action: "approve",
  correctedValue: null,
  correctedCurrency: null,
  note: null,
};

function previous(patch: Partial<PreviousValue> = {}): PreviousValue {
  return {
    value: "INV-2025-0847",
    currency: null,
    evidence: "Invoice Number: INV-2025-0847",
    review: approval,
    ...patch,
  };
}

function next(patch: Partial<ExtractedValue> = {}): ExtractedValue {
  return {
    field: "invoice_number",
    fieldType: "string",
    value: "INV-2025-0847",
    sourceText: "INV-2025-0847",
    currency: null,
    evidence: "Invoice Number: INV-2025-0847",
    evidenceStart: null,
    evidenceEnd: null,
    gapReason: null,
    gapDetail: null,
    ...patch,
  };
}

const vendorNext = () =>
  next({
    field: "vendor_name",
    value: "MERIDIAN OFFICE SUPPLIES LLC",
    sourceText: "MERIDIAN OFFICE SUPPLIES LLC",
    evidence: "MERIDIAN OFFICE SUPPLIES LLC",
  });

const gap = {
  value: null,
  sourceText: null,
  currency: null,
  evidence: null,
  evidenceStart: null,
  evidenceEnd: null,
  gapReason: "not_found",
  gapDetail: "Not in the document.",
} as const;

describe("decideCarryOver", () => {
  it("carries the review when the evidence is still in the new text and the value is the same", () => {
    expect(decideCarryOver(previous(), next(), invoiceV2)).toBe(approval);
  });

  it("carries nothing when there is no earlier version of the field", () => {
    expect(decideCarryOver(undefined, next(), invoiceV2)).toBeNull();
  });

  it("carries nothing when the previous value was never reviewed", () => {
    expect(decideCarryOver(previous({ review: null }), next(), invoiceV2)).toBeNull();
  });

  it("does not carry a review of a previous gap, even if the new version finds the value", () => {
    const reviewedGap = previous({ value: null, evidence: null });

    expect(decideCarryOver(reviewedGap, next(), invoiceV2)).toBeNull();
  });

  it("does not carry a review onto a new gap", () => {
    expect(decideCarryOver(previous(), next(gap), invoiceV2)).toBeNull();
  });

  // Decided: a gap confirmed absent comes back for review. Both sides being gaps with the same
  // reason only says the model failed the same way twice, not that the field is still absent.
  it("does not carry a gap confirmed absent, even when the new version is a gap for the same reason", () => {
    const confirmedAbsent = previous({ value: null, evidence: null, review: approval });

    expect(decideCarryOver(confirmedAbsent, next(gap), invoiceV2)).toBeNull();
  });

  it("does not carry when the new value differs (invoice v2's due date)", () => {
    const dueV1 = previous({ value: "2025-10-14", evidence: "Due Date: 2025-10-14" });
    const dueV2 = next({
      field: "due_date",
      fieldType: "date",
      value: "2025-11-13",
      sourceText: "2025-11-13",
      evidence: "Due Date: 2025-11-13",
    });

    expect(decideCarryOver(dueV1, dueV2, invoiceV2)).toBeNull();
  });

  it("does not carry when the old evidence is still present but the new value read differs", () => {
    // The LLM attributes a different date to issue_date this time; the old quote is still in v2.
    const issueV1 = previous({ value: "2025-09-14", evidence: "Issue Date: 2025-09-14" });
    const issueV2 = next({
      field: "issue_date",
      fieldType: "date",
      value: "2025-11-13",
      sourceText: "2025-11-13",
      evidence: "Due Date: 2025-11-13",
    });

    expect(decideCarryOver(issueV1, issueV2, invoiceV2)).toBeNull();
  });

  it("does not carry when the amount is the same but the currency differs", () => {
    const text = "Total Due: 5,230.29 USD\nAmount payable: 5,230.29 EUR";
    const totalV1 = previous({
      value: "5230.29",
      currency: "USD",
      evidence: "Total Due: 5,230.29 USD",
    });
    const totalV2 = next({
      field: "total_amount",
      fieldType: "money",
      value: "5230.29",
      sourceText: "5,230.29",
      currency: "EUR",
      evidence: "Amount payable: 5,230.29 EUR",
    });

    expect(decideCarryOver(totalV1, totalV2, text)).toBeNull();
  });

  it("does not carry when the value is unchanged but the old evidence is gone from the new text", () => {
    // Same total, but the line it was verified against was reworded in the new version.
    const text = invoiceV2.replace("Total Due: $6,126.45", "Amount Payable: $5,230.29");
    const totalV1 = previous({
      value: "5230.29",
      currency: "USD",
      evidence: "Total Due: $5,230.29",
    });
    const totalV2 = next({
      field: "total_amount",
      fieldType: "money",
      value: "5230.29",
      sourceText: "$5,230.29",
      currency: "USD",
      evidence: "Amount Payable: $5,230.29",
    });

    expect(decideCarryOver(totalV1, totalV2, text)).toBeNull();
  });

  it("carries across a document whose text shifted around the evidence", () => {
    const evidence = "Invoice Number: INV-2025-0847";
    // v2 inserts "(REVISED)" above it and a paragraph below: the passage moved, its words didn't.
    expect(invoiceV2.indexOf(evidence)).not.toBe(invoiceV1.indexOf(evidence));
    const shifted = `Cover note added by the client.\n\n${invoiceV2}`;

    expect(decideCarryOver(previous({ evidence }), next(), shifted)).toBe(approval);
  });

  it("carries when the evidence is re-flowed across a different line break in the new text", () => {
    const evidence = "MERIDIAN OFFICE SUPPLIES LLC\n482 Commerce Way";
    const reflowed = invoiceV2.replace("SUPPLIES LLC\n482", "SUPPLIES\nLLC  482");

    const result = decideCarryOver(
      previous({ value: "MERIDIAN OFFICE SUPPLIES LLC", evidence }),
      vendorNext(),
      reflowed,
    );

    expect(result).toBe(approval);
  });

  it("does not carry when the evidence reappears only with different letter case", () => {
    const recased = invoiceV2.replace(
      "MERIDIAN OFFICE SUPPLIES LLC",
      "Meridian Office Supplies LLC",
    );

    const result = decideCarryOver(
      previous({ value: "MERIDIAN OFFICE SUPPLIES LLC", evidence: "MERIDIAN OFFICE SUPPLIES LLC" }),
      vendorNext(),
      recased,
    );

    expect(result).toBeNull();
  });

  it("returns the review it was given, correction and note included", () => {
    const correction: CarriableReview = {
      id: "22222222-2222-4222-8222-222222222222",
      action: "correct",
      correctedValue: "INV-2025-0848",
      correctedCurrency: null,
      note: "Typo on the vendor's side",
    };

    expect(decideCarryOver(previous({ review: correction }), next(), invoiceV2)).toEqual(
      correction,
    );
  });
});

describe("decideCarryOver on the real invoice revision", () => {
  // The LLM's answers for each version, quoted from the real parsed text and run through the
  // same verification the worker uses.
  const answer = (
    field: string,
    value: string,
    source_text: string,
    evidence: string,
    currency: string | null = null,
  ) => ({
    field,
    value,
    source_text,
    currency,
    evidence,
    not_found_reason: null,
  });
  const v1 = toExtractedValues("invoice", invoiceV1, {
    fields: [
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
    ],
  });
  const v2 = toExtractedValues("invoice", invoiceV2, {
    fields: [
      answer("invoice_number", "INV-2025-0847", "INV-2025-0847", "Invoice Number: INV-2025-0847"),
      // v2 repeats 2025-09-14 in a new paragraph; the LLM quoting the labelled line is the usual case.
      answer("issue_date", "2025-09-14", "2025-09-14", "Issue Date: 2025-09-14"),
      answer("due_date", "2025-11-13", "2025-11-13", "Due Date: 2025-11-13"),
      answer(
        "vendor_name",
        "MERIDIAN OFFICE SUPPLIES LLC",
        "MERIDIAN OFFICE SUPPLIES LLC",
        "MERIDIAN OFFICE SUPPLIES LLC",
      ),
      answer("total_amount", "6126.45", "$6,126.45", "Total Due: $6,126.45", "USD"),
    ],
  });

  it("verifies every answer in both versions (no gaps), so the comparison is not vacuous", () => {
    expect([...v1, ...v2].filter(({ gapReason }) => gapReason !== null)).toEqual([]);
  });

  it("carries the three unchanged fields and leaves exactly due_date and total_amount pending", () => {
    const carried = v2
      .filter((value) => {
        const before = v1.find(({ field }) => field === value.field)!;
        return decideCarryOver({ ...before, review: approval }, value, invoiceV2) !== null;
      })
      .map(({ field }) => field);

    expect(carried.sort()).toEqual(["invoice_number", "issue_date", "vendor_name"]);
  });
});
