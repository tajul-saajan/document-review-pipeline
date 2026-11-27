import { describe, expect, it } from "vitest";
import { containsEvidence, findEvidence } from "../src/evidence.js";
import { parsedText } from "./parsed-text.js";

const invoiceV1 = parsedText("invoice-001");
const invoiceV2 = parsedText("invoice-001.v2");
const lease = parsedText("lease-excerpt-001");
const report = parsedText("market-report-excerpt-001");

describe("findEvidence", () => {
  it("returns offsets whose slice of the document is the matched text", () => {
    const match = findEvidence(invoiceV1, "Invoice Number: INV-2025-0847");

    expect(match).not.toBeNull();
    expect(match!.text).toBe("Invoice Number: INV-2025-0847");
    expect(invoiceV1.slice(match!.start, match!.end)).toBe(match!.text);
  });

  it("matches a quote across the PDF line break and returns the original text spanning the newline", () => {
    const match = findEvidence(lease, "twenty-four (24) months");

    expect(match).not.toBeNull();
    expect(match!.text).toBe("twenty-four (24)\nmonths");
    expect(lease.slice(match!.start, match!.end)).toBe("twenty-four (24)\nmonths");
  });

  it("matches a tenant/landlord name broken across lines", () => {
    const match = findEvidence(lease, "Harborview Residential LP");

    expect(match?.text).toBe("Harborview\nResidential LP");
  });

  it("tolerates repeated spaces, tabs and surrounding whitespace in the quote", () => {
    const match = findEvidence(lease, "  monthly   rent of\t$2,350.00,  due on\n");

    expect(match?.text).toBe("monthly rent of $2,350.00, due on");
  });

  it("does not include the quote's leading or trailing whitespace in the offsets", () => {
    const match = findEvidence(invoiceV1, "\n Total Due: $5,230.29 \n");

    expect(match).not.toBeNull();
    expect(invoiceV1.slice(match!.start, match!.end)).toBe("Total Due: $5,230.29");
  });

  it("treats typographic quotes and dashes as their plain equivalents", () => {
    expect(
      findEvidence(lease, "Residential LP (“Landlord”) and Dana Okafor (“Tenant”)")?.text,
    ).toBe('Residential LP ("Landlord") and Dana Okafor ("Tenant")');
    expect(findEvidence(lease, "Landlord’s prior written consent")?.text).toBe(
      "Landlord's\nprior written consent",
    );
    expect(findEvidence(report, "Market Area: Eastport–Harborview Submarket")?.text).toBe(
      "Market Area: Eastport-Harborview Submarket",
    );
    expect(findEvidence(lease, "twenty—four (24) months")).not.toBeNull();
  });

  it("matches plain quotes against typographic characters in the document", () => {
    const document = "The tenant’s deposit — “refundable” — is held in trust.";

    expect(findEvidence(document, `The tenant's deposit - "refundable" - is held`)?.text).toBe(
      "The tenant’s deposit — “refundable” — is held",
    );
  });

  it("does not match the vendor name re-cased by the LLM", () => {
    expect(findEvidence(invoiceV1, "Meridian Office Supplies LLC")).toBeNull();
  });

  it("matches the vendor name as printed (upper-case)", () => {
    expect(findEvidence(invoiceV1, "MERIDIAN OFFICE SUPPLIES LLC")?.text).toBe(
      "MERIDIAN OFFICE SUPPLIES LLC",
    );
  });

  it("does not match changed wording or reformatted numbers", () => {
    expect(findEvidence(lease, "monthly rent of $2350.00")).toBeNull();
    expect(findEvidence(lease, "monthly rent is $2,350.00")).toBeNull();
    expect(findEvidence(lease, "twenty four (24) months")).toBeNull();
    expect(findEvidence(report, "vacancy rate declined to 4.2 %")).toBeNull();
  });

  it("does not match when whitespace is removed between words", () => {
    expect(findEvidence(lease, "twenty-four (24)months")).toBeNull();
  });

  it("returns null for an empty or whitespace-only quote", () => {
    expect(findEvidence(invoiceV1, "")).toBeNull();
    expect(findEvidence(invoiceV1, "   \n\t ")).toBeNull();
  });

  it("validates against the version given: v1 due date and total are not in v2's text", () => {
    expect(findEvidence(invoiceV2, "Due Date: 2025-10-14")).toBeNull();
    expect(findEvidence(invoiceV2, "Total Due: $5,230.29")).toBeNull();
  });

  it("finds the unchanged invoice lines in v2's text", () => {
    expect(findEvidence(invoiceV2, "Issue Date: 2025-09-14")).not.toBeNull();
    expect(findEvidence(invoiceV2, "Invoice Number: INV-2025-0847")).not.toBeNull();
    expect(findEvidence(invoiceV2, "MERIDIAN OFFICE SUPPLIES LLC")).not.toBeNull();
  });

  it("finds v2's own due date and total in v2's text", () => {
    expect(findEvidence(invoiceV2, "Due Date: 2025-11-13")).not.toBeNull();
    expect(findEvidence(invoiceV2, "Total Due: $6,126.45")).not.toBeNull();
  });
});

describe("containsEvidence", () => {
  it("agrees with findEvidence", () => {
    expect(containsEvidence(lease, "twenty-four (24) months")).toBe(true);
    expect(containsEvidence(invoiceV1, "Meridian Office Supplies LLC")).toBe(false);
    expect(containsEvidence(invoiceV1, "")).toBe(false);
  });
});
