import type { PreviousValueDto } from "@lomi/contracts";
import { describe, expect, it } from "vitest";
import { asSentence, hasChanged } from "../src/lib/labels";

// Failure reasons are shown inside a sentence in the banner; one full stop, never two.
describe("asSentence", () => {
  it("keeps a reason that already ends a sentence as it is", () => {
    expect(asSentence("OCR isn't supported.")).toBe("OCR isn't supported.");
    expect(asSentence("Server has closed the connection.")).toBe(
      "Server has closed the connection.",
    );
  });

  it("adds a full stop when the reason has none", () => {
    expect(asSentence("unknown error")).toBe("unknown error.");
    expect(asSentence("Check ANTHROPIC_API_KEY. (request req_123)")).toBe(
      "Check ANTHROPIC_API_KEY. (request req_123).",
    );
  });

  it("ignores trailing whitespace", () => {
    expect(asSentence("worker_crashed_repeatedly \n")).toBe("worker_crashed_repeatedly.");
  });
});

function previous(value: string | null, currency: string | null = null): PreviousValueDto {
  return {
    versionNo: 1,
    value,
    sourceText: value,
    currency,
    gapReason: value === null ? "not_found" : null,
    review: null,
  };
}

// Decides whether a value is shown as "changed — was X": the brief requires changed values to
// show their previous value and review after a re-extraction.
describe("hasChanged", () => {
  it("is false on a first version (nothing to compare with)", () => {
    expect(hasChanged({ value: "2025-10-14", currency: null }, null)).toBe(false);
  });

  it("is false when value and currency are the same", () => {
    expect(hasChanged({ value: "5230.29", currency: "USD" }, previous("5230.29", "USD"))).toBe(
      false,
    );
  });

  it("is true when the value differs (invoice v2 total)", () => {
    expect(hasChanged({ value: "6126.45", currency: "USD" }, previous("5230.29", "USD"))).toBe(
      true,
    );
  });

  it("is true when only the currency differs", () => {
    expect(hasChanged({ value: "100.00", currency: "EUR" }, previous("100.00", "USD"))).toBe(true);
  });

  it("is true when a value appears where the previous version had a gap, and vice versa", () => {
    expect(hasChanged({ value: "52000", currency: "USD" }, previous(null))).toBe(true);
    expect(hasChanged({ value: null, currency: null }, previous("52000", "USD"))).toBe(true);
  });

  it("is false when both versions are gaps", () => {
    expect(hasChanged({ value: null, currency: null }, previous(null))).toBe(false);
  });
});
