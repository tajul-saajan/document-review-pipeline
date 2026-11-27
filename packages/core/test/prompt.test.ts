import { describe, expect, it } from "vitest";
import { DocumentType, FIELDS } from "../src/fields.js";
import { buildExtractionPrompt } from "../src/prompt.js";
import { parsedText } from "./parsed-text.js";

const TEXTS = {
  [DocumentType.Invoice]: parsedText("invoice-001"),
  [DocumentType.Lease]: parsedText("lease-excerpt-001"),
  [DocumentType.MarketReport]: parsedText("market-report-excerpt-001"),
};

describe("buildExtractionPrompt", () => {
  it.each(Object.values(DocumentType))(
    "asks for every expected %s field and includes the document text unchanged",
    (type) => {
      const { system, user } = buildExtractionPrompt(type, TEXTS[type]);
      const prompt = `${system}\n${user}`;

      for (const { field } of FIELDS[type]) {
        expect(prompt).toContain(field);
      }
      expect(user).toContain(TEXTS[type]);
    },
  );
});
