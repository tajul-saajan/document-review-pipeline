import { describe, expect, it } from "vitest";
import { isCurrencyEvidenced } from "../src/currency.js";

describe("isCurrencyEvidenced", () => {
  it.each([
    ["USD", "a bare dollar sign", "Total Due: $5,230.29"],
    ["USD", "the ISO code", "Total: USD 5,230.29"],
    ["USD", "US$", "Total: US$ 5,230.29"],
    ["EUR", "the euro sign before a European-format amount", "Gesamtbetrag: € 1.234,56"],
    ["EUR", "the ISO code before a European-format amount", "Gesamtbetrag: EUR 1.234,56"],
    ["EUR", "the euro sign after the amount", "Montant: 1.234,56 €"],
    ["EUR", "the code in brackets", "Total (EUR): 1.234,56"],
    ["GBP", "the pound sign", "Monthly rent: £2,350.00"],
    ["JPY", "the yen sign", "Total ¥120,000"],
    ["CNY", "the yuan sign", "Total ¥1,200.00"],
    ["BRL", "R$", "Total: R$ 100,00"],
    ["CAD", "C$", "Total: C$ 100.00"],
    ["AUD", "A$", "Total: A$ 100.00"],
    ["INR", "the rupee sign", "Total: ₹500"],
    // Accepted ambiguity: a bare "$" is consistent with any dollar currency; the reviewer sees
    // the code and can correct it.
    ["CAD", "a bare dollar sign", "Total Due: $100.00"],
  ])("accepts %s evidenced by %s", (code, _, evidence) => {
    expect(isCurrencyEvidenced(code, evidence)).toBe(true);
  });

  it.each([
    ["USD", "R$ (Brazilian real)", "Total: R$ 100,00"],
    ["USD", "C$ (Canadian dollar)", "Total: C$ 100.00"],
    ["USD", "A$ (Australian dollar)", "Total: A$ 100.00"],
    ["USD", "S$ (Singapore dollar)", "Total: S$ 100.00"],
    ["BRL", "a bare dollar sign", "Total: $100.00"],
    ["USD", "a euro amount", "Gesamtbetrag: € 1.234,56"],
    ["EUR", "a dollar amount", "Total Due: $5,230.29"],
    ["GBP", "a euro amount", "Gesamtbetrag: € 1.234,56"],
    ["USD", "an amount with no currency marker", "Total Due: 5,230.29"],
    ["USD", "USD only inside a longer word", "Total: 100 USDC"],
    ["EUR", "EUR only inside a longer word", "Total: 100 EUROS"],
  ])("rejects %s when the evidence has %s", (code, _, evidence) => {
    expect(isCurrencyEvidenced(code, evidence)).toBe(false);
  });

  it.each([
    ["a lower-case code", "usd"],
    ["a currency name", "US Dollar"],
    ["a symbol", "$"],
    ["an empty string", ""],
    ["a two-letter code", "US"],
  ])("rejects %s instead of an ISO 4217 code, even with a matching symbol", (_, code) => {
    expect(isCurrencyEvidenced(code, "Total Due: $5,230.29 USD")).toBe(false);
  });
});
