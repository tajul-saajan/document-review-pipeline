import { describe, expect, it } from "vitest";
import { FieldType } from "../src/fields.js";
import { canonicalFromSource, isValidValue } from "../src/values.js";

describe("isValidValue", () => {
  describe("date", () => {
    it.each(["2025-10-14", "2025-03-01", "2024-02-29"])("accepts %s", (value) => {
      expect(isValidValue(FieldType.Date, value)).toBe(true);
    });

    it.each([
      ["a written-out date", "March 1, 2025"],
      ["an impossible day", "2025-02-30"],
      ["Feb 29 in a non-leap year", "2025-02-29"],
      ["month 13", "2025-13-01"],
      ["unpadded parts", "2025-3-1"],
      ["a US-style date", "10/14/2025"],
      ["a timestamp", "2025-10-14T00:00:00Z"],
      ["surrounding whitespace", " 2025-10-14"],
      ["an empty string", ""],
    ])("rejects %s", (_, value) => {
      expect(isValidValue(FieldType.Date, value)).toBe(false);
    });
  });

  describe("money", () => {
    // Any number of decimal places is a valid shape; whether they match the document is checked
    // against the printed source (see extraction.test.ts, "precision must match the document").
    it.each(["5230.29", "75", "2350.00", "1985", "3525.0", "0.075"])("accepts %s", (value) => {
      expect(isValidValue(FieldType.Money, value)).toBe(true);
    });

    it.each([
      ["a currency symbol and separator", "$5,230.29"],
      ["a thousands separator", "5,230.29"],
      ["a European decimal comma", "1234,56"],
      ["a currency symbol", "$5230.29"],
      ["a currency code", "5230.29 USD"],
      ["a trailing dot", "5230."],
      ["words", "two thousand"],
      ["an empty string", ""],
    ])("rejects %s", (_, value) => {
      expect(isValidValue(FieldType.Money, value)).toBe(false);
    });
  });

  describe("percent", () => {
    it.each(["4.2", "3.8", "5"])("accepts %s", (value) => {
      expect(isValidValue(FieldType.Percent, value)).toBe(true);
    });

    it.each([
      ["a percent sign", "4.2%"],
      ["a spaced percent sign", "4.2 %"],
      ["words", "four point two"],
      ["an empty string", ""],
    ])("rejects %s", (_, value) => {
      expect(isValidValue(FieldType.Percent, value)).toBe(false);
    });
  });

  describe("number", () => {
    it.each(["24", "96", "1.5"])("accepts %s", (value) => {
      expect(isValidValue(FieldType.Number, value)).toBe(true);
    });

    it.each([
      ["a number with a unit", "24 months"],
      ["a number in words", "twenty-four"],
      ["scientific notation", "2.4e1"],
      ["an empty string", ""],
    ])("rejects %s", (_, value) => {
      expect(isValidValue(FieldType.Number, value)).toBe(false);
    });
  });

  describe("string", () => {
    it("accepts non-empty text", () => {
      expect(isValidValue(FieldType.String, "MERIDIAN OFFICE SUPPLIES LLC")).toBe(true);
    });

    it.each([
      ["an empty string", ""],
      ["whitespace only", "  \n "],
    ])("rejects %s", (_, value) => {
      expect(isValidValue(FieldType.String, value)).toBe(false);
    });
  });
});

describe("canonicalFromSource", () => {
  describe("numbers keep the printed digits and decimal places", () => {
    it.each([
      [FieldType.Money, "$2,350.00", "2350.00"],
      [FieldType.Money, "$3,525.00", "3525.00"],
      [FieldType.Money, "$5,230.29", "5230.29"],
      [FieldType.Money, "$1,985", "1985"],
      [FieldType.Money, "$75.00", "75.00"],
      [FieldType.Money, "3525.0", "3525.0"],
      [FieldType.Percent, "4.2%", "4.2"],
      [FieldType.Percent, "3.8%", "3.8"],
      [FieldType.Number, "twenty-four (24)", "24"],
      [FieldType.Number, "96", "96"],
      [FieldType.Number, "-12.5", "-12.5"],
    ])("%s %j → %j", (type, printed, canonical) => {
      expect(canonicalFromSource(type, printed)).toBe(canonical);
    });

    it("does not drop printed trailing zeros", () => {
      expect(canonicalFromSource(FieldType.Money, "$3,525.00")).not.toBe("3525");
    });
  });

  describe("separator styles", () => {
    it.each([
      ["comma grouping, dot decimal", "1,234.56", "1234.56"],
      ["dot grouping, comma decimal", "1.234,56", "1234.56"],
      ["space grouping, comma decimal", "1 234,56", "1234.56"],
      ["no-break space grouping", "1 234,56", "1234.56"],
      ["apostrophe grouping", "1'234.56", "1234.56"],
      ["several comma groups", "1,234,567.89", "1234567.89"],
      ["several dot groups", "1.234.567,89", "1234567.89"],
      ["several space groups", "1 234 567,89", "1234567.89"],
      ["euro symbol before", "€ 1.234,56", "1234.56"],
      ["ISO code before", "EUR 1.234,56", "1234.56"],
      ["euro symbol after", "1.234,56 €", "1234.56"],
      ["pound symbol", "£2,350.00", "2350.00"],
      ["a lone comma with two decimals", "100,00", "100.00"],
      ["a lone comma with one decimal", "1,5", "1.5"],
      ["a lone comma before three digits (grouping)", "1,200", "1200"],
      ["a lone dot before three digits (grouping)", "1.200", "1200"],
    ])("reads %s: %j → %j", (_, printed, canonical) => {
      expect(canonicalFromSource(FieldType.Money, printed)).toBe(canonical);
    });
  });

  describe("numbers that cannot be read unambiguously", () => {
    it.each([
      ["empty text", ""],
      ["whitespace only", "  \n "],
      ["no digits", "two thousand dollars"],
      ["a number only in words", "twenty-four"],
      ["two amounts", "$2,350.00 and $75.00"],
      ["two percentages", "4.2%, down from 4.9%"],
      ["a whole labelled line with two numbers", "Sales Tax (8.625%): $415.29"],
    ])("returns null for %s", (_, printed) => {
      expect(canonicalFromSource(FieldType.Money, printed)).toBeNull();
    });

    // Regressions: each once broke "keep digits and decimal places exactly; null unless exactly
    // one number" (".5%" was read as 5, a value 10x too large).
    it.each([
      ["two numbers separated by a plain space", "24 36", null],
      ["a model number followed by a quantity", "SD-400 4", null],
      ["a leading-zero decimal before three digits", "0.075", "0.075"],
      ["a bare leading decimal point", ".5%", "0.5"],
      ["malformed comma grouping", "1,234,56", null],
      ["a three-decimal percentage (invoice sales tax)", "8.625%", "8.625"],
    ])("regression: %s %j → %j", (_, printed, expected) => {
      expect(canonicalFromSource(FieldType.Percent, printed)).toBe(expected);
    });

    it("still reads a lone separator before three digits as grouping for money (documented ambiguity)", () => {
      expect(canonicalFromSource(FieldType.Money, "€1.200")).toBe("1200");
      expect(canonicalFromSource(FieldType.Money, "$0.075")).toBe("0.075");
    });
  });

  describe("dates", () => {
    it.each([
      ["ISO", "2025-03-01", "2025-03-01"],
      ["month day, year", "March 1, 2025", "2025-03-01"],
      ["abbreviated month with ordinal", "Mar. 1st, 2025", "2025-03-01"],
      ["day month year", "1 March 2025", "2025-03-01"],
      ["no comma", "March 1 2025", "2025-03-01"],
      ["zero-padded day", "March 01, 2025", "2025-03-01"],
      ["upper-case month", "MARCH 1, 2025", "2025-03-01"],
      ["September abbreviated as Sept.", "Sept. 14, 2025", "2025-09-14"],
      ["leap day in a leap year", "February 29, 2024", "2024-02-29"],
      ["the lease end date", "February 28, 2027", "2027-02-28"],
    ])("reads %s: %j → %j", (_, printed, canonical) => {
      expect(canonicalFromSource(FieldType.Date, printed)).toBe(canonical);
    });

    it.each([
      ["a US/EU-ambiguous numeric date", "03/01/2025"],
      ["a dotted numeric date", "01.03.2025"],
      ["an unpadded ISO-like date", "2025-3-1"],
      ["an impossible ISO date", "2025-02-30"],
      ["an impossible written date", "February 30, 2025"],
      ["leap day in a non-leap year", "February 29, 2025"],
      ["an unknown month", "Smarch 1, 2025"],
      ["a two-letter month abbreviation", "Ma 1, 2025"],
      ["a two-digit year", "March 1, 25"],
      ["no day", "March 2025"],
      ["a date inside a labelled line", "Due Date: 2025-10-14"],
      ["empty text", ""],
    ])("returns null for %s", (_, printed) => {
      expect(canonicalFromSource(FieldType.Date, printed)).toBeNull();
    });
  });

  describe("strings", () => {
    it("collapses whitespace and line breaks and trims", () => {
      expect(canonicalFromSource(FieldType.String, "  Harborview\nResidential   LP ")).toBe(
        "Harborview Residential LP",
      );
    });

    it("keeps case as printed", () => {
      expect(canonicalFromSource(FieldType.String, "MERIDIAN OFFICE SUPPLIES LLC")).toBe(
        "MERIDIAN OFFICE SUPPLIES LLC",
      );
    });

    it.each([
      ["empty", ""],
      ["whitespace-only", " \n\t "],
    ])("returns null for %s text", (_, printed) => {
      expect(canonicalFromSource(FieldType.String, printed)).toBeNull();
    });
  });
});
