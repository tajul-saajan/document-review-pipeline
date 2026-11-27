import { describe, expect, it } from "vitest";
import { FieldType } from "../src/fields.js";
import { isValidValue } from "../src/values.js";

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
    it.each(["5230.29", "75", "2350.00", "1985", "3525.0"])("accepts %s", (value) => {
      expect(isValidValue(FieldType.Money, value)).toBe(true);
    });

    it.each([
      ["a currency symbol and separator", "$5,230.29"],
      ["a thousands separator", "5,230.29"],
      ["a currency symbol", "$5230.29"],
      ["a currency code", "5230.29 USD"],
      ["three decimals", "5230.299"],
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
